package handler

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"testing"

	"github.com/tigerowo/infinite-canvas/model"
)

func TestSiliconImagePath(t *testing.T) {
	channel := model.ModelChannel{Protocol: "openai", BaseURL: "https://api.siliconflow.cn/v1"}
	for _, modelName := range []string{"Qwen/Qwen-Image-Edit", "Qwen/Qwen-Image-Edit-2509"} {
		if got := resolveAIProxyPath(channel, modelName, "/images/edits"); got != "/images/generations" {
			t.Fatalf("%s edits path: got %q", modelName, got)
		}
		if got := resolveAIProxyPath(channel, modelName, "/images/generations"); got != "/images/generations" {
			t.Fatalf("%s generations path: got %q", modelName, got)
		}
	}
	// 其他渠道/模型不受影响。
	other := model.ModelChannel{Protocol: "openai", BaseURL: "https://api.openai.com/v1"}
	if got := resolveAIProxyPath(other, "Qwen/Qwen-Image-Edit", "/images/edits"); got != "/images/edits" {
		t.Fatalf("other channel path: got %q", got)
	}
	for _, modelName := range []string{"Qwen/Qwen-Image", "OpenMOSS-Team/MOSS-Image"} {
		if got := resolveAIProxyPath(channel, modelName, "/images/edits"); got != "/images/generations" {
			t.Fatalf("%s edits fallback path: got %q", modelName, got)
		}
	}
	if got := resolveAIProxyPath(channel, "Qwen/Qwen-Plus", "/images/edits"); got != "/images/edits" {
		t.Fatalf("unrelated model path: got %q", got)
	}
}

func TestNormalizeSiliconImageBody(t *testing.T) {
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	_ = w.WriteField("model", "Qwen/Qwen-Image-Edit")
	_ = w.WriteField("prompt", "把参考图变成水彩画风格")
	_ = w.WriteField("size", "1024x1024")
	_ = w.WriteField("quality", "auto")
	_ = w.WriteField("n", "1")
	fw, _ := w.CreateFormFile("image", "ref.jpg")
	_, _ = fw.Write([]byte("JPEGDATA"))
	_ = w.Close()

	body, err := normalizeSiliconImageBody(buf.Bytes(), w.FormDataContentType(), "Qwen/Qwen-Image-Edit")
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if payload["model"] != "Qwen/Qwen-Image-Edit" || payload["prompt"] != "把参考图变成水彩画风格" {
		t.Fatalf("fields mismatch: %v", payload)
	}
	img, ok := payload["image"].(string)
	if !ok || img == "" {
		t.Fatalf("image missing: %v", payload)
	}
	for _, key := range []string{"quality", "n"} {
		if _, exists := payload[key]; exists {
			t.Fatalf("OpenAI field %q not removed", key)
		}
	}
}

func TestPrepareSiliconImageRequest(t *testing.T) {
	channel := model.ModelChannel{Protocol: "openai", BaseURL: "https://api.siliconflow.cn/v1"}
	input := aiProtocolRequest{
		channel:     channel,
		modelName:   "Qwen/Qwen-Image-Edit-2509",
		endpoint:    "/images/edits",
		contentType: "application/json",
		body:        []byte(`{"model":"Qwen/Qwen-Image-Edit-2509","prompt":"x"}`),
	}
	got, stop, err := prepareSiliconImageRequest(input)
	if err != nil || !stop {
		t.Fatalf("got stop %v err %v", stop, err)
	}
	if got.failureLabel != "硅基流动" || got.contentType != "application/json" {
		t.Fatalf("label/type: %q %q", got.failureLabel, got.contentType)
	}
}

// 纯文生图模型带参考图时必须删掉 image/image_urls，否则上游拒绝参数。
func TestSiliconTextOnlyImageFallback(t *testing.T) {
	channel := model.ModelChannel{Protocol: "openai", BaseURL: "https://api.siliconflow.cn/v1"}
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	_ = w.WriteField("model", "OpenMOSS-Team/MOSS-Image")
	_ = w.WriteField("prompt", "a cat")
	fw, _ := w.CreateFormFile("image", "ref.jpg")
	_, _ = fw.Write([]byte("JPEGDATA"))
	_ = w.Close()
	got, stop, err := prepareSiliconImageRequest(aiProtocolRequest{
		mode: aiProtocolProxyRequest, channel: channel, modelName: "OpenMOSS-Team/MOSS-Image",
		endpoint: "/images/edits", contentType: w.FormDataContentType(), body: buf.Bytes(),
	})
	if err != nil || !stop {
		t.Fatalf("stop=%v err=%v", stop, err)
	}
	var payload map[string]any
	if err := json.Unmarshal(got.body, &payload); err != nil {
		t.Fatal(err)
	}
	if _, ok := payload["image"]; ok {
		t.Fatalf("image should be removed: %v", payload)
	}
	if payload["prompt"] != "a cat" {
		t.Fatalf("prompt lost: %v", payload)
	}
}
