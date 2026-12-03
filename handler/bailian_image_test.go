package handler

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"strings"
	"testing"

	"github.com/tigerowo/infinite-canvas/model"
)

const bailianTestBaseURL = "https://dashscope.aliyuncs.com/compatible-mode/v1"

// 画布生图任务链路：proxyAIRequest 先用 path 钩子改写路径，再用 url 钩子构造完整 URL。
// 这里把两步串起来验证，确保百炼生图打到原生接口而不是 compatible-mode/v1 下的 404 路径。
func TestBailianImagePathAndURL(t *testing.T) {
	channel := model.ModelChannel{Protocol: "openai", BaseURL: bailianTestBaseURL}
	for _, modelName := range []string{"qwen-image-3.0-pro", "qwen-image-3.0", "qwen-image-2.1-pro", "z-image-turbo"} {
		t.Run(modelName, func(t *testing.T) {
			for _, endpoint := range []string{"/images/generations", "/images/edits"} {
				upstreamPath := resolveAIProxyPath(channel, modelName, endpoint)
				if upstreamPath != bailianImageNativePath {
					t.Fatalf("path for %s: got %q, want %q", endpoint, upstreamPath, bailianImageNativePath)
				}
				got := resolveAIProxyURL(channel, modelName, upstreamPath)
				want := "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"
				if got != want {
					t.Fatalf("URL for %s: got %q, want %q", endpoint, got, want)
				}
			}
		})
	}
}

// URL 钩子也兼容直接传原始端点（未经过 path 钩子），防止其他调用路径遗漏。
func TestBailianImageURLRawEndpoint(t *testing.T) {
	channel := model.ModelChannel{Protocol: "openai", BaseURL: " https://dashscope.aliyuncs.com/compatible-mode/v1/ "}
	got := resolveAIProxyURL(channel, "qwen-image-3.0", "/images/generations")
	want := "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

// 非百炼渠道（即使模型名命中）与非百炼模型都不应被改写。
func TestBailianImageNoImpactOnOthers(t *testing.T) {
	// 普通 OpenAI 渠道不应被百炼 adapter 改写。
	channel := model.ModelChannel{Protocol: "openai", BaseURL: "https://api.openai.com/v1"}
	for _, endpoint := range []string{"/images/generations", "/images/edits", "/chat/completions"} {
		if got := resolveAIProxyPath(channel, "qwen-image-3.0", endpoint); got != endpoint {
			t.Errorf("openai channel: path got %q, want %q", got, endpoint)
		}
		if got := resolveAIProxyURL(channel, "qwen-image-3.0", endpoint); got == "" {
			t.Errorf("openai channel: empty URL for %s", endpoint)
		}
	}
	// Ark 既有的 edits -> generations 改写不受影响。
	ark := model.ModelChannel{Protocol: "ark", BaseURL: "https://ark.cn-beijing.volces.com/api/v3"}
	if got := resolveAIProxyPath(ark, "qwen-image-3.0", "/images/edits"); got != "/images/generations" {
		t.Fatalf("ark edits rewrite broken: got %q", got)
	}
	// 百炼渠道但非生图模型，保持默认路径。
	bailian := model.ModelChannel{Protocol: "openai", BaseURL: bailianTestBaseURL}
	if got := resolveAIProxyPath(bailian, "qwen-plus", "/chat/completions"); got != "/chat/completions" {
		t.Fatalf("non-image model path: got %q", got)
	}
}

func TestBailianImagePrepareBody(t *testing.T) {
	channel := model.ModelChannel{Protocol: "openai", BaseURL: bailianTestBaseURL}
	input := aiProtocolRequest{
		mode:        aiProtocolProxyRequest,
		channel:     channel,
		modelName:   "qwen-image-3.0-pro",
		endpoint:    "/images/generations",
		path:        bailianImageNativePath,
		contentType: "application/json",
		body:        []byte(`{"model":"qwen-image-3.0-pro","prompt":"一只橘猫","size":"1024x1024","n":1}`),
	}
	got, stop, err := prepareBailianImageRequest(input)
	if err != nil || !stop {
		t.Fatalf("got stop %v, error %v", stop, err)
	}
	if got.failureLabel != "阿里云百炼" {
		t.Fatalf("failureLabel got %q", got.failureLabel)
	}
	if got.contentType != "application/json" {
		t.Fatalf("contentType got %q", got.contentType)
	}
	var native struct {
		Model string `json:"model"`
		Input struct {
			Messages []struct {
				Role    string `json:"role"`
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"messages"`
		} `json:"input"`
		Parameters struct {
			PromptExtend bool   `json:"prompt_extend"`
			Size         string `json:"size"`
		} `json:"parameters"`
	}
	if err := json.Unmarshal(got.body, &native); err != nil {
		t.Fatalf("unmarshal native body: %v", err)
	}
	if native.Model != "qwen-image-3.0-pro" {
		t.Fatalf("model got %q", native.Model)
	}
	if len(native.Input.Messages) != 1 || native.Input.Messages[0].Role != "user" ||
		len(native.Input.Messages[0].Content) != 1 || native.Input.Messages[0].Content[0].Text != "一只橘猫" {
		t.Fatalf("messages mismatch: %+v", native.Input.Messages)
	}
	if !native.Parameters.PromptExtend || native.Parameters.Size != "1024*1024" {
		t.Fatalf("parameters mismatch: %+v", native.Parameters)
	}
}

func TestPrepareBailianImageRequestChain(t *testing.T) {
	channel := model.ModelChannel{Protocol: "openai", BaseURL: bailianTestBaseURL}
	got, provider, err := prepareAIProtocolRequest(aiProtocolRequest{
		mode:        aiProtocolProxyRequest,
		channel:     channel,
		modelName:   "z-image-turbo",
		endpoint:    "/images/generations",
		path:        bailianImageNativePath,
		contentType: "application/json",
		body:        []byte(`{"model":"z-image-turbo","prompt":"a cat","size":"1024x1024"}`),
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if provider != "model:bailian-image" {
		t.Fatalf("provider got %q", provider)
	}
	if got.failureLabel != "阿里云百炼" {
		t.Fatalf("failureLabel got %q", got.failureLabel)
	}
}

func TestNormalizeBailianSize(t *testing.T) {
	tests := map[string]string{
		"1024x1024": "1024*1024",
		"1024X1024": "1024*1024",
		"2048*2048": "2048*2048",
		"":          "1024*1024",
		"  ":        "1024*1024",
	}
	for in, want := range tests {
		if got := normalizeBailianSize(in); got != want {
			t.Errorf("normalizeBailianSize(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestReadBailianImageURLs(t *testing.T) {
	tests := []struct {
		name    string
		payload string
		want    []string
	}{
		{
			name:    "sync choices",
			payload: `{"output":{"choices":[{"message":{"content":[{"image":"https://a.example/1.png"}]}}]}}`,
			want:    []string{"https://a.example/1.png"},
		},
		{
			name:    "async results",
			payload: `{"output":{"results":[{"image_url":"https://a.example/2.png"}]}}`,
			want:    []string{"https://a.example/2.png"},
		},
		{
			name:    "error payload",
			payload: `{"code":"InvalidApiKey","message":"bad"}`,
			want:    nil,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := readBailianImageURLs([]byte(tt.payload))
			if len(got) != len(tt.want) {
				t.Fatalf("got %v, want %v", got, tt.want)
			}
			for i := range got {
				if got[i] != tt.want[i] {
					t.Fatalf("got %v, want %v", got, tt.want)
				}
			}
		})
	}
}

// 图生图 multipart 请求必须转成百炼原生 content 里的 image(data URL)+text，
// 否则 multipart body 直接 JSON.Unmarshal 会失败，画布报「AI 接口请求失败」。
func TestBailianImagePrepareMultipartEdit(t *testing.T) {
	channel := model.ModelChannel{Protocol: "openai", BaseURL: bailianTestBaseURL}
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	_ = w.WriteField("model", "qwen-image-3.0-pro")
	_ = w.WriteField("prompt", "把参考图变成水彩画风格")
	_ = w.WriteField("size", "1024x1024")
	part, err := w.CreateFormFile("image", "ref.jpg")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = part.Write([]byte("fake-jpeg-bytes"))
	_ = w.Close()

	got, stop, err := prepareBailianImageRequest(aiProtocolRequest{
		mode:        aiProtocolProxyRequest,
		channel:     channel,
		modelName:   "qwen-image-3.0-pro",
		endpoint:    "/images/edits",
		path:        bailianImageNativePath,
		contentType: w.FormDataContentType(),
		body:        buf.Bytes(),
	})
	if err != nil || !stop {
		t.Fatalf("stop=%v err=%v", stop, err)
	}
	if got.contentType != "application/json" {
		t.Fatalf("contentType=%q", got.contentType)
	}
	var native struct {
		Model string `json:"model"`
		Input struct {
			Messages []struct {
				Role    string `json:"role"`
				Content []struct {
					Image string `json:"image"`
					Text  string `json:"text"`
				} `json:"content"`
			} `json:"messages"`
		} `json:"input"`
		Parameters struct {
			Size string `json:"size"`
		} `json:"parameters"`
	}
	if err := json.Unmarshal(got.body, &native); err != nil {
		t.Fatal(err)
	}
	if native.Model != "qwen-image-3.0-pro" || native.Parameters.Size != "1024*1024" {
		t.Fatalf("model=%q size=%q", native.Model, native.Parameters.Size)
	}
	if len(native.Input.Messages) != 1 || len(native.Input.Messages[0].Content) != 2 {
		t.Fatalf("content len=%d", len(native.Input.Messages[0].Content))
	}
	c := native.Input.Messages[0].Content
	if !strings.HasPrefix(c[0].Image, "data:image/") || !strings.Contains(c[0].Image, ";base64,") {
		t.Fatalf("image=%q", c[0].Image[:min(len(c[0].Image), 60)])
	}
	if c[1].Text != "把参考图变成水彩画风格" {
		t.Fatalf("text=%q", c[1].Text)
	}
}

// z-image-turbo 是纯文生图模型，带参考图的 edits 请求必须退化为只含 text 的
// content，否则百炼返回 "Field 'text' is required in content item."。
func TestBailianImageMultipartEditFallback(t *testing.T) {
	channel := model.ModelChannel{Protocol: "openai", BaseURL: bailianTestBaseURL}
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	_ = w.WriteField("prompt", "a cat")
	part, _ := w.CreateFormFile("image", "ref.jpg")
	_, _ = part.Write([]byte("fake"))
	_ = w.Close()
	got, _, err := prepareBailianImageRequest(aiProtocolRequest{
		mode: aiProtocolProxyRequest, channel: channel, modelName: "z-image-turbo",
		endpoint: "/images/edits", path: bailianImageNativePath,
		contentType: w.FormDataContentType(), body: buf.Bytes(),
	})
	if err != nil {
		t.Fatal(err)
	}
	var native struct {
		Input struct {
			Messages []struct {
				Content []map[string]any `json:"content"`
			} `json:"messages"`
		} `json:"input"`
	}
	if err := json.Unmarshal(got.body, &native); err != nil {
		t.Fatal(err)
	}
	c := native.Input.Messages[0].Content
	if len(c) != 1 || c[0]["text"] != "a cat" {
		t.Fatalf("fallback content=%+v", c)
	}
}
