// Package proto implements the pclock wire format (see PROTOCOL.md).
package proto

import (
	"encoding/binary"
	"encoding/json"
	"errors"
)

// EncodeBinary builds [uint32 BE header length][JSON header][payload].
func EncodeBinary(header any, payload []byte) ([]byte, error) {
	h, err := json.Marshal(header)
	if err != nil {
		return nil, err
	}
	out := make([]byte, 4+len(h)+len(payload))
	binary.BigEndian.PutUint32(out, uint32(len(h)))
	copy(out[4:], h)
	copy(out[4+len(h):], payload)
	return out, nil
}

// BinaryHeader is the union of fields used in binary frame headers.
type BinaryHeader struct {
	Type string `json:"type"`
	ID   string `json:"id,omitempty"`
	Seq  int    `json:"seq"`
	Last bool   `json:"last"`
}

var ErrShortFrame = errors.New("binary frame too short")

func DecodeBinary(buf []byte) (BinaryHeader, []byte, error) {
	var h BinaryHeader
	if len(buf) < 4 {
		return h, nil, ErrShortFrame
	}
	n := binary.BigEndian.Uint32(buf)
	if n > 64*1024 || 4+int(n) > len(buf) {
		return h, nil, ErrShortFrame
	}
	if err := json.Unmarshal(buf[4:4+n], &h); err != nil {
		return h, nil, err
	}
	return h, buf[4+n:], nil
}

// Incoming is the union of fields in server → device text messages.
type Incoming struct {
	Type   string `json:"type"`
	ID     string `json:"id"`
	Kind   string `json:"kind"`
	Stream string `json:"stream"`
	FPS    int    `json:"fps"`
	Path   string `json:"path"`
	Size   int64  `json:"size"`
}

type Result struct {
	Type  string `json:"type"`
	ID    string `json:"id"`
	OK    bool   `json:"ok"`
	Data  any    `json:"data,omitempty"`
	Error string `json:"error,omitempty"`
}

func OK(id string, data any) Result { return Result{Type: "result", ID: id, OK: true, Data: data} }

func Fail(id string, err error) Result {
	return Result{Type: "result", ID: id, OK: false, Error: err.Error()}
}
