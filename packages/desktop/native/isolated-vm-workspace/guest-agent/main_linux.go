//go:build linux

package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	afVSOCK          = 40
	hostVMAddressCID = 2
	// The architecture's own terminal ioctl numbers (TIOCSWINSZ is 0x5414 on arm64, not the PowerPC value).
	tioCGPTN   = syscall.TIOCGPTN
	tioCSPTLCK = syscall.TIOCSPTLCK
	tioCSWINSZ = syscall.TIOCSWINSZ
)

type kernelSettings struct {
	requestID string
	nonce     string
	port      uint32
}

func readKernelSettings() (kernelSettings, error) {
	data, err := os.ReadFile("/proc/cmdline")
	if err != nil {
		return kernelSettings{}, errors.New("Linux kernel command line is unavailable")
	}
	values := map[string]string{}
	for _, part := range strings.Fields(string(data)) {
		key, value, found := strings.Cut(part, "=")
		if found && strings.HasPrefix(key, "orvlet.") {
			values[key] = value
		}
	}
	port, err := strconv.ParseUint(values["orvlet.vsock_port"], 10, 32)
	if err != nil || port == 0 || len(values["orvlet.request_id"]) != 36 || len(values["orvlet.nonce"]) != 32 {
		return kernelSettings{}, errors.New("Orvlet VM launch settings are invalid")
	}
	return kernelSettings{requestID: values["orvlet.request_id"], nonce: values["orvlet.nonce"], port: uint32(port)}, nil
}

// sockaddrVM mirrors Linux struct sockaddr_vm; the standard syscall package has no AF_VSOCK address type.
type sockaddrVM struct {
	family    uint16
	reserved1 uint16
	port      uint32
	cid       uint32
	flags     uint8
	zero      [3]uint8
}

func connectVSOCK(fd int, cid, port uint32) error {
	address := sockaddrVM{family: afVSOCK, port: port, cid: cid}
	_, _, errno := syscall.Syscall(syscall.SYS_CONNECT, uintptr(fd), uintptr(unsafe.Pointer(&address)), unsafe.Sizeof(address))
	if errno != 0 {
		return errno
	}
	return nil
}

func connectToHost(settings kernelSettings) (*os.File, error) {
	deadline := time.Now().Add(90 * time.Second)
	for time.Now().Before(deadline) {
		fd, err := syscall.Socket(afVSOCK, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
		if err == nil {
			err = connectVSOCK(fd, hostVMAddressCID, settings.port)
		}
		if err == nil {
			return os.NewFile(uintptr(fd), "orvlet-vsock"), nil
		}
		if fd >= 0 {
			_ = syscall.Close(fd)
		}
		time.Sleep(100 * time.Millisecond)
	}
	return nil, errors.New("the host VM execution service did not accept a guest connection")
}

type messageWriter struct {
	mu        sync.Mutex
	file      io.Writer
	requestID string
	nonce     string
	sequence  uint64
}

func (writer *messageWriter) send(message Message) error {
	writer.mu.Lock()
	defer writer.mu.Unlock()
	message.Version = protocolVersion
	message.RequestID = writer.requestID
	message.Nonce = writer.nonce
	message.Sequence = writer.sequence
	writer.sequence++
	return writeMessage(writer.file, message)
}

func sendError(writer *messageWriter, code, message string) {
	_ = writer.send(Message{Kind: "error", Code: code, Message: message})
}

func prepareRuntimeDirectories() error {
	for _, path := range []string{"/dev", "/dev/pts", "/proc", "/tmp", "/run"} {
		if err := os.MkdirAll(path, 0o755); err != nil {
			return errors.New("the guest runtime directory could not be prepared")
		}
	}
	if err := syscall.Mount("devtmpfs", "/dev", "devtmpfs", 0, "mode=0755"); err != nil && err != syscall.EBUSY {
		return errors.New("the guest device filesystem is unavailable")
	}
	// devtmpfs hides the initramfs /dev, so the terminal mount point is created inside it.
	if err := os.MkdirAll("/dev/pts", 0o755); err != nil {
		return errors.New("the guest terminal mount point could not be prepared")
	}
	if err := syscall.Mount("devpts", "/dev/pts", "devpts", 0, "mode=0620,ptmxmode=0666"); err != nil && err != syscall.EBUSY {
		return errors.New("the guest terminal device filesystem is unavailable")
	}
	if _, err := os.Lstat("/dev/ptmx"); errors.Is(err, os.ErrNotExist) {
		if err := os.Symlink("pts/ptmx", "/dev/ptmx"); err != nil && !errors.Is(err, os.ErrExist) {
			return errors.New("the guest terminal device is unavailable")
		}
	}
	if err := syscall.Mount("proc", "/proc", "proc", 0, ""); err != nil && err != syscall.EBUSY {
		return errors.New("the guest process filesystem is unavailable")
	}
	if err := os.Chmod("/tmp", 0o1777); err != nil {
		return errors.New("the guest temporary folder is unavailable")
	}
	return nil
}

func mountWorkspaceShares(shares []WorkspaceShare, workingDirectory string) (uint32, uint32, error) {
	if len(shares) == 0 || len(shares) > 64 {
		return 0, 0, errors.New("workspace shares are invalid")
	}
	// Create every mount point before mounting parent directories, which can themselves be shared read-only.
	for _, share := range shares {
		cleanPath := filepath.Clean(share.Path)
		if !filepath.IsAbs(share.Path) || cleanPath != share.Path || cleanPath == "/" || !shareTagPattern.MatchString(share.Tag) {
			return 0, 0, errors.New("workspace share is invalid")
		}
		if err := os.MkdirAll(share.Path, 0o755); err != nil {
			return 0, 0, errors.New("a workspace mount point could not be prepared")
		}
	}
	ordered := append([]WorkspaceShare(nil), shares...)
	sort.SliceStable(ordered, func(i, j int) bool {
		return len(filepath.Clean(ordered[i].Path)) < len(filepath.Clean(ordered[j].Path))
	})
	for _, share := range ordered {
		flags := uintptr(syscall.MS_NODEV | syscall.MS_NOSUID)
		if share.ReadOnly {
			flags |= syscall.MS_RDONLY
		}
		if err := syscall.Mount(share.Tag, share.Path, "virtiofs", flags, ""); err != nil {
			return 0, 0, errors.New("a selected workspace folder could not be attached to the guest")
		}
	}
	var owner syscall.Stat_t
	selectedLength := -1
	for _, share := range shares {
		root := filepath.Clean(share.Path)
		cwd := filepath.Clean(workingDirectory)
		if cwd != root && (len(cwd) <= len(root) || cwd[:len(root)] != root || cwd[len(root)] != filepath.Separator) {
			continue
		}
		if len(root) > selectedLength {
			if err := syscall.Stat(share.Path, &owner); err != nil {
				return 0, 0, errors.New("the primary workspace is unavailable in the guest")
			}
			selectedLength = len(root)
		}
	}
	if selectedLength < 0 {
		return 0, 0, errors.New("the command folder is outside the attached workspace")
	}
	// Commands run as the user that owns the workspace share. Virtualization.framework may present
	// shared files as owned by root; the command then runs as the guest's root, which reaches only
	// this disposable guest and the shares (read-only shares are enforced by the host device).
	return owner.Uid, owner.Gid, nil
}

func prepareCommandHome(uid, gid uint32) error {
	const home = "/tmp/orvlet-home"
	if err := os.MkdirAll(home, 0o700); err != nil {
		return errors.New("the guest command home could not be prepared")
	}
	if err := os.Chown(home, int(uid), int(gid)); err != nil {
		return errors.New("the guest command home could not be assigned")
	}
	if err := os.Chmod(home, 0o700); err != nil {
		return errors.New("the guest command home permissions could not be set")
	}
	return nil
}

func guestEnvironment(request map[string]string) []string {
	values := map[string]string{
		"PATH":   "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"HOME":   "/tmp/orvlet-home",
		"TMPDIR": "/tmp",
		"TMP":    "/tmp",
		"TEMP":   "/tmp",
	}
	reserved := map[string]struct{}{"PATH": {}, "HOME": {}, "PWD": {}, "CDPATH": {}, "TMPDIR": {}, "TMP": {}, "TEMP": {}}
	keys := make([]string, 0, len(request))
	for key := range request {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		if _, skip := reserved[key]; skip || strings.ContainsAny(key, "=\x00") || strings.ContainsRune(request[key], '\x00') {
			continue
		}
		values[key] = request[key]
	}
	keys = keys[:0]
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	env := make([]string, 0, len(keys))
	for _, key := range keys {
		env = append(env, key+"="+values[key])
	}
	return env
}

func processExitCode(err error, process *os.Process) int32 {
	if err == nil {
		return 0
	}
	var exitError *exec.ExitError
	if errors.As(err, &exitError) {
		if status, ok := exitError.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			return int32(128 + status.Signal())
		}
		return int32(exitError.ExitCode())
	}
	if process != nil {
		_ = syscall.Kill(-process.Pid, syscall.SIGTERM)
	}
	return 125
}

func ioctl(fd int, request uintptr, value unsafe.Pointer) error {
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), request, uintptr(value))
	if errno != 0 {
		return errno
	}
	return nil
}

type terminalSize struct{ Row, Col, Xpixel, Ypixel uint16 }

func createPTY(columns, rows uint16) (*os.File, *os.File, error) {
	masterFD, err := syscall.Open("/dev/ptmx", syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, errors.New("guest pseudo-terminal is unavailable")
	}
	master := os.NewFile(uintptr(masterFD), "orvlet-pty-master")
	unlock := int32(0)
	if err := ioctl(masterFD, tioCSPTLCK, unsafe.Pointer(&unlock)); err != nil {
		master.Close()
		return nil, nil, errors.New("guest pseudo-terminal could not be unlocked")
	}
	var index uint32
	if err := ioctl(masterFD, tioCGPTN, unsafe.Pointer(&index)); err != nil {
		master.Close()
		return nil, nil, errors.New("guest pseudo-terminal number is unavailable")
	}
	slave, err := os.OpenFile(fmt.Sprintf("/dev/pts/%d", index), os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		master.Close()
		return nil, nil, errors.New("guest pseudo-terminal could not be opened")
	}
	if columns > 0 && rows > 0 {
		size := terminalSize{Row: rows, Col: columns}
		if err := ioctl(masterFD, tioCSWINSZ, unsafe.Pointer(&size)); err != nil {
			master.Close()
			slave.Close()
			return nil, nil, errors.New("guest terminal dimensions could not be set")
		}
	}
	return master, slave, nil
}

type receivedMessage struct {
	message Message
	err     error
}

func executeCommand(reader *bufio.Reader, writer *messageWriter, start Message, uid, gid uint32) int32 {
	terminal := start.Columns != nil && start.Rows != nil
	command := exec.Command(start.Command.File, start.Command.Arguments...)
	command.Dir = start.Command.WorkingDirectory
	command.Env = guestEnvironment(start.Command.Environment)
	command.SysProcAttr = &syscall.SysProcAttr{
		Credential: &syscall.Credential{Uid: uid, Gid: gid, Groups: []uint32{gid}},
		Setpgid:    !terminal,
		Setsid:     terminal,
		Setctty:    terminal,
		Ctty:       0,
	}
	var input io.WriteCloser
	var ptyMaster, ptySlave *os.File
	if terminal {
		var err error
		ptyMaster, ptySlave, err = createPTY(*start.Columns, *start.Rows)
		if err != nil {
			sendError(writer, "terminal_unavailable", "The guest terminal could not start.")
			return 125
		}
		command.Stdin, command.Stdout, command.Stderr = ptySlave, ptySlave, ptySlave
	} else {
		stdin, err := command.StdinPipe()
		if err != nil {
			sendError(writer, "stdin_unavailable", "Guest command input is unavailable.")
			return 125
		}
		input = stdin
		command.Stdout = streamWriter{writer: writer, kind: "stdout"}
		command.Stderr = streamWriter{writer: writer, kind: "stderr"}
	}
	if err := command.Start(); err != nil {
		if ptyMaster != nil {
			ptyMaster.Close()
			ptySlave.Close()
		}
		sendError(writer, "spawn_failed", "The guest could not start the requested command.")
		return 125
	}
	if ptySlave != nil {
		_ = ptySlave.Close()
	}
	var ptyOutputDone chan struct{}
	if ptyMaster != nil {
		ptyOutputDone = make(chan struct{})
		go func() { _, _ = io.Copy(streamWriter{writer: writer, kind: "stdout"}, ptyMaster); close(ptyOutputDone) }()
	}
	waitResult := make(chan int32, 1)
	go func() {
		err := command.Wait()
		if ptyOutputDone != nil {
			<-ptyOutputDone
			_ = ptyMaster.Close()
		}
		code := processExitCode(err, command.Process)
		// Flush guest buffers so workspace writes reach the host share before the exit is reported.
		syscall.Sync()
		_ = writer.send(Message{Kind: "exit", ExitCode: &code})
		waitResult <- code
	}()

	expectedSequence := uint64(1)
	incoming := make(chan receivedMessage, 1)
	readerDone := make(chan struct{})
	defer close(readerDone)
	go func() {
		for {
			message, err := readMessage(reader)
			select {
			case incoming <- receivedMessage{message: message, err: err}:
			case <-readerDone:
				return
			}
			if err != nil {
				return
			}
		}
	}()
	for {
		select {
		case code := <-waitResult:
			return code
		case received := <-incoming:
			if received.err != nil {
				_ = syscall.Kill(-command.Process.Pid, syscall.SIGTERM)
				return 125
			}
			message := received.message
			if message.RequestID != start.RequestID || message.Nonce != start.Nonce || message.Sequence != expectedSequence {
				_ = syscall.Kill(-command.Process.Pid, syscall.SIGTERM)
				return 125
			}
			expectedSequence++
			switch message.Kind {
			case "stdin":
				if terminal {
					_ = writeAll(ptyMaster, message.Payload)
				} else if input != nil {
					_ = writeAll(input, message.Payload)
				}
			case "stdin-end":
				if terminal {
					_ = writeAll(ptyMaster, []byte{4})
				} else if input != nil {
					_ = input.Close()
					input = nil
				}
			case "resize":
				if !terminal {
					_ = syscall.Kill(-command.Process.Pid, syscall.SIGTERM)
					return 125
				}
				size := terminalSize{Row: *message.Rows, Col: *message.Columns}
				if err := ioctl(int(ptyMaster.Fd()), tioCSWINSZ, unsafe.Pointer(&size)); err != nil {
					_ = syscall.Kill(-command.Process.Pid, syscall.SIGTERM)
					return 125
				}
			case "signal":
				signal := map[string]syscall.Signal{"SIGINT": syscall.SIGINT, "SIGTERM": syscall.SIGTERM, "SIGHUP": syscall.SIGHUP}[message.Signal]
				_ = syscall.Kill(-command.Process.Pid, signal)
			default:
				_ = syscall.Kill(-command.Process.Pid, syscall.SIGTERM)
				return 125
			}
		}
	}
}

type streamWriter struct {
	writer *messageWriter
	kind   string
}

func (output streamWriter) Write(bytes []byte) (int, error) {
	if len(bytes) == 0 {
		return 0, nil
	}
	written := 0
	for written < len(bytes) {
		end := written + maximumPayloadSize
		if end > len(bytes) {
			end = len(bytes)
		}
		if err := output.writer.send(Message{Kind: output.kind, Payload: append([]byte(nil), bytes[written:end]...)}); err != nil {
			return written, err
		}
		written = end
	}
	return len(bytes), nil
}

func runGuest(file *os.File, settings kernelSettings) int32 {
	reader := bufio.NewReader(file)
	writer := &messageWriter{file: file, requestID: settings.requestID, nonce: settings.nonce}
	if err := writer.send(Message{Kind: "ready"}); err != nil {
		return 125
	}
	start, err := readMessage(reader)
	if err != nil || start.Kind != "start" || start.Sequence != 0 || start.RequestID != settings.requestID || start.Nonce != settings.nonce {
		sendError(writer, "handshake_failed", "The VM launch request could not be verified.")
		return 125
	}
	if start.Network == "allowlist" {
		sendError(writer, "network_unavailable", "Network allowlist is not available in this VM.")
		return 125
	}
	if err := prepareRuntimeDirectories(); err != nil {
		sendError(writer, "guest_runtime_unavailable", "The guest runtime could not be prepared: "+err.Error())
		return 125
	}
	uid, gid, err := mountWorkspaceShares(start.WorkspaceShares, start.Command.WorkingDirectory)
	if err != nil {
		sendError(writer, "workspace_unavailable", "A selected workspace folder could not be attached: "+err.Error())
		return 125
	}
	if err := prepareCommandHome(uid, gid); err != nil {
		sendError(writer, "guest_runtime_unavailable", "The guest command home could not be prepared.")
		return 125
	}
	return executeCommand(reader, writer, start, uid, gid)
}

func main() {
	os.Exit(int(run()))
}

func run() int32 {
	isInit := os.Getpid() == 1
	if isInit {
		// As the guest init program, power the VM off instead of exiting, which would panic the kernel.
		defer powerOff()
		// The launch settings come from /proc/cmdline, which the kernel does not mount for init.
		if err := os.MkdirAll("/proc", 0o755); err == nil {
			_ = syscall.Mount("proc", "/proc", "proc", 0, "")
		}
	}
	settings, err := readKernelSettings()
	if err != nil {
		return 125
	}
	file, err := connectToHost(settings)
	if err != nil {
		return 125
	}
	code := runGuest(file, settings)
	_ = file.Close()
	if code < 0 || code > 255 {
		code = 125
	}
	return code
}

func powerOff() {
	_ = syscall.Kill(-1, syscall.SIGKILL)
	syscall.Sync()
	_ = syscall.Reboot(syscall.LINUX_REBOOT_CMD_POWER_OFF)
	select {}
}
