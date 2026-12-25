package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"testing"
)

type shortWriter struct{ buffer bytes.Buffer }

func (writer *shortWriter) Write(data []byte) (int, error) {
	if len(data) > 3 {
		data = data[:3]
	}
	return writer.buffer.Write(data)
}

func validStartMessage() Message {
	return Message{
		Version: protocolVersion, Kind: "start", RequestID: "00000000-0000-4000-8000-000000000001",
		Nonce: "0123456789abcdef0123456789abcdef", Network: "off",
		Command:         &GuestCommand{File: "/bin/sh", WorkingDirectory: "/workspace/project", Environment: map[string]string{}},
		WorkspaceShares: []WorkspaceShare{{Tag: "orvlet-workspace", Path: "/workspace/project", ReadOnly: false}},
	}
}

func TestProtocolFrameRoundTrip(t *testing.T) {
	message := validStartMessage()
	var encoded bytes.Buffer
	if err := writeMessage(&encoded, message); err != nil {
		t.Fatal(err)
	}
	decoded, err := readMessage(bufio.NewReader(&encoded))
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Kind != message.Kind || decoded.RequestID != message.RequestID || decoded.WorkspaceShares[0] != message.WorkspaceShares[0] {
		t.Fatalf("decoded message does not match: %#v", decoded)
	}
}

func TestProtocolRejectsOutsideWorkspaceAndDuplicateTags(t *testing.T) {
	message := validStartMessage()
	message.Command.WorkingDirectory = "/Users/other"
	if err := message.validate(); err == nil {
		t.Fatal("expected outside workspace to be rejected")
	}

	message = validStartMessage()
	message.WorkspaceShares = append(message.WorkspaceShares, WorkspaceShare{Tag: "orvlet-workspace", Path: "/workspace/other", ReadOnly: true})
	if err := message.validate(); err == nil {
		t.Fatal("expected duplicate share tag to be rejected")
	}
}

func TestProtocolRejectsOversizedAndZeroFrames(t *testing.T) {
	for _, length := range []uint32{0, maximumFrameSize + 1} {
		var input bytes.Buffer
		var header [4]byte
		binary.BigEndian.PutUint32(header[:], length)
		input.Write(header[:])
		if _, err := readMessage(bufio.NewReader(&input)); err == nil {
			t.Fatalf("expected length %d to be rejected", length)
		}
	}
}

func TestProtocolWritesCompleteFramesToShortWriter(t *testing.T) {
	message := validStartMessage()
	writer := &shortWriter{}
	if err := writeMessage(writer, message); err != nil {
		t.Fatal(err)
	}
	decoded, err := readMessage(bufio.NewReader(&writer.buffer))
	if err != nil {
		t.Fatal(err)
	}
	if decoded.RequestID != message.RequestID {
		t.Fatalf("unexpected request ID: %s", decoded.RequestID)
	}
}

func TestProtocolRejectsTrailingJSONAndMalformedSignalFields(t *testing.T) {
	message := validStartMessage()
	var encoded bytes.Buffer
	if err := writeMessage(&encoded, message); err != nil {
		t.Fatal(err)
	}
	frame := encoded.Bytes()[4:]
	var input bytes.Buffer
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(frame)+2))
	input.Write(header[:])
	input.Write(frame)
	input.WriteString("{}")
	if _, err := readMessage(bufio.NewReader(&input)); err == nil {
		t.Fatal("expected trailing JSON to be rejected")
	}

	signal := Message{Version: protocolVersion, Kind: "signal", RequestID: message.RequestID, Nonce: message.Nonce, Signal: "SIGTERM", Payload: []byte("unexpected")}
	if err := signal.validate(); err == nil {
		t.Fatal("expected unrelated signal fields to be rejected")
	}
}

func TestProtocolRequiresGuestWorkspacePathsAndNormalizedWorkingDirectory(t *testing.T) {
	message := validStartMessage()
	message.WorkspaceShares[0].Path = "/tmp/project"
	if err := message.validate(); err == nil {
		t.Fatal("expected a host-private guest path to be rejected")
	}

	message = validStartMessage()
	message.Command.WorkingDirectory = "/workspace/project/../project"
	if err := message.validate(); err == nil {
		t.Fatal("expected a non-normalized working directory to be rejected")
	}
}
