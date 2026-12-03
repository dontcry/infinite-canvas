package handler

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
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

// 百炼只有 qwen-image 系列支持图生图（content 里放 image + text）。
// z-image-turbo / wan2.7-image 是纯文生图模型，传 image 会报
// "Field 'text' is required in content item."，因此图生图请求对它们退化为文生图。
var bailianImageEditModels = map[string]bool{
	"qwen-image-3.0-pro":   true,
	"qwen-image-3.0":       true,
	"qwen-image-2.1-pro":   true,
	"qwen-image-2.1-turbo": true,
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
// 文生图：JSON body，prompt 放进 input.messages[].content[].text。
// 图生图：multipart body（image 文件 + prompt/size），转成 content 里的
// {"image": data:...;base64,...} + {"text": prompt}，百炼原生原生接口支持
// data URL 输入图（qwen-image-3.0 系列 1-3 张、2.1 系列 1-10 张）。
// size: 1024x1024 -> 1024*1024。
func prepareBailianImageRequest(input aiProtocolRequest) (aiProtocolRequest, bool, error) {
	if !isBailianImageChannel(input.channel) || !isBailianImageModel(input.modelName) {
		return input, false, nil
	}
	if input.endpoint != "/images/generations" && input.endpoint != "/images/edits" {
		return input, false, nil
	}
	input.failureLabel = "阿里云百炼"

	var prompt, size string
	var images []string
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(input.contentType)), "multipart/form-data") {
		fields, imgs, err := parseBailianMultipartImages(input.body, input.contentType)
		if err != nil {
			return input, true, err
		}
		prompt = fields["prompt"]
		size = fields["size"]
		images = imgs
	} else {
		var openai struct {
			Model  string `json:"model"`
			Prompt string `json:"prompt"`
			Size   string `json:"size"`
			N      int    `json:"n"`
		}
		if err := json.Unmarshal(input.body, &openai); err != nil {
			return input, true, err
		}
		prompt, size = openai.Prompt, openai.Size
	}

	content := make([]any, 0, len(images)+1)
	// 只有支持图生图的模型才把参考图放进 content；纯文生图模型退化处理。
	if bailianImageEditModels[strings.ToLower(strings.TrimSpace(input.modelName))] {
		for _, image := range images {
			content = append(content, map[string]any{"image": image})
		}
	}
	content = append(content, map[string]any{"text": prompt})

	msg := map[string]any{
		"role":    "user",
		"content": content,
	}
	native := map[string]any{
		"model":      input.modelName,
		"input":      map[string]any{"messages": []any{msg}},
		"parameters": map[string]any{"prompt_extend": true, "size": normalizeBailianSize(size)},
	}
	body, err := json.Marshal(native)
	if err != nil {
		return input, true, err
	}
	input.body = body
	input.contentType = "application/json"
	return input, true, nil
}

// parseBailianMultipartImages 从画布图生图 multipart 中提取文本字段与图片 data URL。
func parseBailianMultipartImages(body []byte, contentType string) (map[string]string, []string, error) {
	_, params, err := mime.ParseMediaType(contentType)
	if err != nil {
		return nil, nil, err
	}
	form, err := multipart.NewReader(bytes.NewReader(body), params["boundary"]).ReadForm(32 << 20)
	if err != nil {
		return nil, nil, err
	}
	defer form.RemoveAll()

	fields := map[string]string{}
	for key, values := range form.Value {
		if len(values) > 0 {
			fields[key] = values[0]
		}
	}
	var images []string
	for _, key := range []string{"image", "image[]", "images"} {
		for _, header := range form.File[key] {
			file, err := header.Open()
			if err != nil {
				return nil, nil, err
			}
			data, err := io.ReadAll(file)
			_ = file.Close()
			if err != nil {
				return nil, nil, err
			}
			if len(data) == 0 {
				continue
			}
			mimeType := strings.ToLower(strings.TrimSpace(strings.Split(header.Header.Get("Content-Type"), ";")[0]))
			if !strings.HasPrefix(mimeType, "image/") {
				if detected := strings.ToLower(strings.Split(http.DetectContentType(data), ";")[0]); strings.HasPrefix(detected, "image/") {
					mimeType = detected
				} else {
					mimeType = "image/jpeg"
				}
			}
			images = append(images, "data:"+mimeType+";base64,"+base64.StdEncoding.EncodeToString(data))
		}
	}
	return fields, images, nil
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
