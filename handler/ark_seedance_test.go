package handler

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"strings"
	"testing"
)

func TestNormalizeArkImageBody(t *testing.T) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	_ = writer.WriteField("model", "doubao-seedream-5-5-261028")
	_ = writer.WriteField("prompt", "不要使用中文。create a poster")
	_ = writer.WriteField("size", "2048x2048")
	_ = writer.WriteField("n", "1")
	_ = writer.WriteField("response_format", "url")
	part, err := writer.CreateFormFile("image", "ref.png")
	if err != nil {
		t.Fatal(err)
	}
	// 最小 PNG 魔数；http.DetectContentType 会识别为 image/png
	_, _ = part.Write([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a})
	_ = writer.Close()

	out, err := normalizeArkImageBody(body.Bytes(), writer.FormDataContentType(), "")
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	if err := json.Unmarshal(out, &payload); err != nil {
		t.Fatalf("output is not JSON: %v", err)
	}
	if payload["model"] != "doubao-seedream-5-5-261028" {
		t.Fatalf("model = %v", payload["model"])
	}
	if payload["size"] != "2048x2048" {
		t.Fatalf("size = %v", payload["size"])
	}
	for _, key := range []string{"n", "response_format"} {
		if _, ok := payload[key]; ok {
			t.Errorf("field %q should be removed", key)
		}
	}
	images, ok := payload["image"].([]any)
	if !ok || len(images) != 1 {
		t.Fatalf("image = %#v", payload["image"])
	}
	dataURL, _ := images[0].(string)
	if !strings.HasPrefix(dataURL, "data:image/png;base64,") {
		t.Fatalf("image data URL prefix = %q", dataURL)
	}
}

func TestNormalizeArkImageBodyKeepsJSON(t *testing.T) {
	in := []byte(`{"model":"doubao-seedream-5-5-261028","prompt":"x"}`)
	out, err := normalizeArkImageBody(in, "application/json", "")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(in, out) {
		t.Fatalf("JSON body changed: %s", out)
	}
}

func TestNormalizeArkImageBodyModelFallback(t *testing.T) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	_ = writer.WriteField("prompt", "a cat")
	_ = writer.Close()
	out, err := normalizeArkImageBody(body.Bytes(), writer.FormDataContentType(), "doubao-seedream-4-0-250828")
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	_ = json.Unmarshal(out, &payload)
	if payload["model"] != "doubao-seedream-4-0-250828" {
		t.Fatalf("model fallback = %v", payload["model"])
	}
}
