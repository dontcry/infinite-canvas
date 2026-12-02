package handler

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/tigerowo/infinite-canvas/model"
)

// 百炼生图模型：官方 compatible-mode 的 /images/generations 返回 404，
// 必须走百炼原生 multimodal-generation/generation 接口。
// 这里把画布发出的 OpenAI 风格请求翻译成百炼原生格式，使画布无需外部桥
// 即可直接使用普通百炼渠道（baseUrl 含 dashscope.aliyuncs.com）出图。
var bailianImageModels = map[string]bool{
	"qwen-image-3.0-pro": true,
	"qwen-image-3.0":     true,
	"qwen-image-2.1-pro": true,
	"z-image-turbo":      true,
	"wan2.7-image":       true,
	"wan2.7-image-pro":   true,
}

const bailianImageNativePath = "/api/v1/services/aigc/multimodal-generation/generation"

func isBailianImageChannel(channel model.ModelChannel) bool {
	base := strings.ToLower(strings.TrimSpace(channel.BaseURL))
	return strings.Contains(base, "dashscope.aliyuncs.com")
}

func isBailianImageModel(modelName string) bool {
	return bailianImageModels[strings.ToLower(strings.TrimSpace(modelName))]
}

// bailianImageURL 直接构造百炼原生完整 URL。普通百炼渠道 baseUrl 形如
// https://dashscope.aliyuncs.com/compatible-mode/v1，不能在其后直接拼接
// /api/v1/services/...，必须取 scheme+host 再拼原生路径。
//
// 注意：proxyAIRequest 会先经 path 钩子把 /images/generations 改写成原生路径，
// 再把改写后的路径传进本 URL 钩子，因此这里同时兼容「原始端点」和「原生路径」。
func bailianImageURL(channel model.ModelChannel, modelName string, path string) (string, bool) {
	if !isBailianImageChannel(channel) || !isBailianImageModel(modelName) {
		return "", false
	}
	if path != bailianImageNativePath && path != "/images/generations" && path != "/images/edits" {
		return "", false
	}
	base := strings.TrimRight(strings.TrimSpace(channel.BaseURL), "/")
	// 取到 dashscope.aliyuncs.com 主机部分（去掉 compatible-mode/v1 等后缀）
	idx := strings.Index(base, "dashscope.aliyuncs.com")
	if idx < 0 {
		return "", false
	}
	schemeEnd := strings.Index(base, "://")
	if schemeEnd < 0 {
		return "", false
	}
	// 只取主机名部分（不含 scheme），再与 schemePrefix 拼接，避免 https://https://
	host := base[idx : idx+len("dashscope.aliyuncs.com")]
	return schemePrefix(base) + host + bailianImageNativePath, true
}

func schemePrefix(base string) string {
	if i := strings.Index(base, "://"); i >= 0 {
		return base[:i+3]
	}
	return "https://"
}

// prepareBailianImageRequest 把 OpenAI 风格 body 转成百炼原生 body。
// size: 1024x1024 -> 1024*1024；prompt 放进 input.messages[].content[].text。
func prepareBailianImageRequest(input aiProtocolRequest) (aiProtocolRequest, bool, error) {
	if !isBailianImageChannel(input.channel) || !isBailianImageModel(input.modelName) {
		return input, false, nil
	}
	if input.endpoint != "/images/generations" && input.endpoint != "/images/edits" {
		return input, false, nil
	}
	input.failureLabel = "阿里云百炼"

	var openai struct {
		Model  string `json:"model"`
		Prompt string `json:"prompt"`
		Size   string `json:"size"`
		N      int    `json:"n"`
	}
	if err := json.Unmarshal(input.body, &openai); err != nil {
		return input, true, err
	}
	size := normalizeBailianSize(openai.Size)

	msg := map[string]any{
		"role":    "user",
		"content": []any{map[string]any{"text": openai.Prompt}},
	}
	native := map[string]any{
		"model":      input.modelName,
		"input":      map[string]any{"messages": []any{msg}},
		"parameters": map[string]any{"prompt_extend": true, "size": size},
	}
	body, err := json.Marshal(native)
	if err != nil {
		return input, true, err
	}
	input.body = body
	input.contentType = "application/json"
	return input, true, nil
}

func normalizeBailianSize(size string) string {
	size = strings.TrimSpace(size)
	replacer := strings.NewReplacer("x", "*", "X", "*")
	size = replacer.Replace(size)
	if size == "" {
		return "1024*1024"
	}
	return size
}

// readBailianImageURLs 从百炼原生响应中抠出图片 URL。
// 同步接口：output.choices[].message.content[].image
// 异步接口：output.results[].image_url / url / image
func readBailianImageURLs(payload []byte) []string {
	var resp struct {
		Output struct {
			Choices []struct {
				Message struct {
					Content []struct {
						Image string `json:"image"`
					} `json:"content"`
				} `json:"message"`
			} `json:"choices"`
			Results []map[string]any `json:"results"`
		} `json:"output"`
	}
	if json.Unmarshal(payload, &resp) != nil {
		return nil
	}
	var urls []string
	for _, choice := range resp.Output.Choices {
		for _, part := range choice.Message.Content {
			if u := strings.TrimSpace(part.Image); u != "" {
				urls = append(urls, u)
			}
		}
	}
	for _, result := range resp.Output.Results {
		for _, key := range []string{"image_url", "url", "image"} {
			if u, _ := result[key].(string); strings.TrimSpace(u) != "" {
				urls = append(urls, strings.TrimSpace(u))
				break
			}
		}
	}
	return urls
}

// copyBailianImageResponse 把百炼原生响应转成画布可识别的 OpenAI 生图格式。
// 画布 collectImageCandidates 不递归 choices/message（除非 chat 场景），
// 因此必须在 adapter 层完成转换，否则会报「图片接口没有返回图片」。
func copyBailianImageResponse(w http.ResponseWriter, response *http.Response, request *http.Request, channel model.ModelChannel, logContext aiLogContext, onFailure func()) bool {
	if !isBailianImageChannel(channel) || !isBailianImageModel(logContext.Model) {
		return false
	}
	if !strings.Contains(request.URL.Path, "multimodal-generation/generation") {
		return false
	}
	payload, _ := io.ReadAll(response.Body)
	urls := readBailianImageURLs(payload)
	if len(urls) == 0 {
		// 非成功响应（如错误 JSON）原样写回，交给上层报错。
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(response.StatusCode)
		_, _ = w.Write(payload)
		saveAIProxyLog(logContext, response.StatusCode, string(payload), "")
		return true
	}
	writeAPIMartImagesResponse(w, response.StatusCode, urls, logContext)
	return true
}
