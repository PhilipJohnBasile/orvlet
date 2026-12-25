package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	protocolVersion    = 1
	maximumFrameSize   = 1 << 20
	maximumPayloadSize = 512 << 10
)

var shareTagPattern = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,64}$`)
var requestIDPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
var environmentNamePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

type GuestCommand struct {
	File             string            `json:"file"`
	Arguments        []string          `json:"arguments"`
	WorkingDirectory string            `json:"workingDirectory"`
	Environment      map[string]string `json:"environment"`
}

type WorkspaceShare struct {
	Tag      string `json:"tag"`
	Path     string `json:"path"`
	ReadOnly bool   `json:"readOnly"`
}

type Message struct {
	Version         int              `json:"version"`
	Kind            string           `json:"kind"`
	RequestID       string           `json:"requestId"`
	Nonce           string           `json:"nonce"`
	Sequence        uint64           `json:"sequence"`
	Command         *GuestCommand    `json:"command,omitempty"`
	WorkspaceShares []WorkspaceShare `json:"workspaceShares,omitempty"`
	Network         string           `json:"network,omitempty"`
	Payload         []byte           `json:"payload,omitempty"`
	ExitCode        *int32           `json:"exitCode,omitempty"`
	Columns         *uint16          `json:"columns,omitempty"`
	Rows            *uint16          `json:"rows,omitempty"`
	Signal          string           `json:"signal,omitempty"`
	Code            string           `json:"code,omitempty"`
	Message         string           `json:"message,omitempty"`
}

func readMessage(reader *bufio.Reader) (Message, error) {
	var header [4]byte
	if _, err := io.ReadFull(reader, header[:]); err != nil {
		return Message{}, err
	}
	length := binary.BigEndian.Uint32(header[:])
	if length == 0 || length > maximumFrameSize {
		return Message{}, fmt.Errorf("invalid frame length %d", length)
	}
	encoded := make([]byte, length)
	if _, err := io.ReadFull(reader, encoded); err != nil {
		return Message{}, err
	}
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	var message Message
	if err := decoder.Decode(&message); err != nil {
		return Message{}, errors.New("malformed VM protocol message")
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return Message{}, errors.New("VM protocol frame contains trailing data")
	}
	if err := message.validate(); err != nil {
		return Message{}, err
	}
	return message, nil
}

func writeMessage(writer io.Writer, message Message) error {
	if err := message.validate(); err != nil {
		return err
	}
	encoded, err := json.Marshal(message)
	if err != nil {
		return err
	}
	if len(encoded) == 0 || len(encoded) > maximumFrameSize {
		return fmt.Errorf("VM protocol frame exceeds %d bytes", maximumFrameSize)
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(encoded)))
	if err := writeAll(writer, header[:]); err != nil {
		return err
	}
	return writeAll(writer, encoded)
}

func writeAll(writer io.Writer, data []byte) error {
	for len(data) > 0 {
		written, err := writer.Write(data)
		if err != nil {
			return err
		}
		if written == 0 {
			return io.ErrShortWrite
		}
		data = data[written:]
	}
	return nil
}

func (message Message) validate() error {
	if message.Version != protocolVersion {
		return errors.New("unsupported VM protocol version")
	}
	if !requestIDPattern.MatchString(message.RequestID) || len(message.Nonce) != 32 {
		return errors.New("invalid VM launch identity")
	}
	for _, value := range message.Nonce {
		if !(value >= '0' && value <= '9' || value >= 'a' && value <= 'f') {
			return errors.New("invalid VM launch nonce")
		}
	}
	if len(message.Payload) > maximumPayloadSize {
		return errors.New("VM protocol payload exceeds its limit")
	}
	switch message.Kind {
	case "start":
		if message.Command == nil || len(message.WorkspaceShares) == 0 || len(message.WorkspaceShares) > 64 || message.Payload != nil || message.ExitCode != nil || message.Signal != "" || message.Code != "" || message.Message != "" {
			return errors.New("start message is missing its command or workspace shares")
		}
		if message.Network != "off" && message.Network != "on" && message.Network != "allowlist" {
			return errors.New("invalid VM network policy")
		}
		if len(message.Command.File) > 4096 || !filepath.IsAbs(message.Command.File) || len(message.Command.WorkingDirectory) > 4096 || !filepath.IsAbs(message.Command.WorkingDirectory) || filepath.Clean(message.Command.WorkingDirectory) != message.Command.WorkingDirectory {
			return errors.New("invalid guest command path")
		}
		if len(message.Command.Arguments) > 4096 || len(message.Command.Environment) > 256 {
			return errors.New("guest command exceeds protocol limits")
		}
		for _, argument := range message.Command.Arguments {
			if strings.ContainsRune(argument, '\x00') || len(argument) > maximumPayloadSize {
				return errors.New("guest command argument exceeds protocol limits")
			}
		}
		for key, value := range message.Command.Environment {
			if !environmentNamePattern.MatchString(key) || strings.ContainsRune(value, '\x00') || len(key) > 256 || len(value) > maximumPayloadSize {
				return errors.New("guest command environment exceeds protocol limits")
			}
		}
		if (message.Columns == nil) != (message.Rows == nil) || message.Columns != nil && (*message.Columns == 0 || *message.Rows == 0) {
			return errors.New("invalid terminal dimensions")
		}
		tags := make(map[string]struct{}, len(message.WorkspaceShares))
		paths := make(map[string]struct{}, len(message.WorkspaceShares))
		cwdAllowed := false
		for _, share := range message.WorkspaceShares {
			if !shareTagPattern.MatchString(share.Tag) || !filepath.IsAbs(share.Path) || filepath.Clean(share.Path) != share.Path || !strings.HasPrefix(share.Path, "/workspace/") || len(share.Path) > 4096 {
				return errors.New("invalid workspace share")
			}
			if _, found := tags[share.Tag]; found {
				return errors.New("duplicate workspace share tag")
			}
			if _, found := paths[share.Path]; found {
				return errors.New("duplicate workspace share path")
			}
			tags[share.Tag] = struct{}{}
			paths[share.Path] = struct{}{}
			root := filepath.Clean(share.Path)
			cwd := filepath.Clean(message.Command.WorkingDirectory)
			if cwd == root || len(cwd) > len(root) && cwd[:len(root)] == root && cwd[len(root)] == filepath.Separator {
				cwdAllowed = true
			}
		}
		if !cwdAllowed {
			return errors.New("command directory is outside the shared workspace")
		}
	case "ready", "stdin-end":
		if message.Command != nil || len(message.WorkspaceShares) != 0 || len(message.Payload) != 0 || message.ExitCode != nil || message.Columns != nil || message.Rows != nil || message.Signal != "" || message.Code != "" || message.Message != "" || message.Network != "" {
			return errors.New("unexpected VM protocol fields")
		}
	case "stdin", "stdout", "stderr":
		if message.Command != nil || len(message.WorkspaceShares) != 0 || message.Payload == nil || message.ExitCode != nil || message.Columns != nil || message.Rows != nil || message.Signal != "" || message.Code != "" || message.Message != "" || message.Network != "" {
			return errors.New("invalid VM stream message")
		}
	case "resize":
		if message.Command != nil || len(message.WorkspaceShares) != 0 || len(message.Payload) != 0 || message.ExitCode != nil || message.Columns == nil || message.Rows == nil || *message.Columns == 0 || *message.Rows == 0 || message.Signal != "" || message.Code != "" || message.Message != "" || message.Network != "" {
			return errors.New("invalid VM resize message")
		}
	case "signal":
		if message.Signal != "SIGINT" && message.Signal != "SIGTERM" && message.Signal != "SIGHUP" {
			return errors.New("invalid guest signal")
		}
		if message.Command != nil || len(message.WorkspaceShares) != 0 || message.Network != "" || len(message.Payload) != 0 || message.ExitCode != nil || message.Columns != nil || message.Rows != nil || message.Code != "" || message.Message != "" {
			return errors.New("unexpected VM signal fields")
		}
	case "exit":
		if message.ExitCode == nil || message.Command != nil || len(message.WorkspaceShares) != 0 || message.Network != "" || len(message.Payload) != 0 || message.Columns != nil || message.Rows != nil || message.Signal != "" || message.Code != "" || message.Message != "" {
			return errors.New("exit message is missing its code")
		}
	case "error":
		if message.Code == "" || len(message.Code) > 128 || len(message.Message) > 4096 || message.Command != nil || len(message.WorkspaceShares) != 0 || message.Network != "" || len(message.Payload) != 0 || message.ExitCode != nil || message.Columns != nil || message.Rows != nil || message.Signal != "" {
			return errors.New("invalid guest error")
		}
	default:
		return errors.New("unknown VM protocol message kind")
	}
	return nil
}
