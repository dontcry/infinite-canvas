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

	"github.com/tigerowo/infinite-canvas/service"
)

func prepareArkSeedanceRequest(input aiProtocolRequest) (aiProtocolRequest, bool, error) {
	if !service.IsArkChannel(input.channel) {
		return input, false, nil
	}
	if input.endpoint == "/videos" {
		input.failureLabel = "火山方舟"
		body, err := normalizeArkSeedanceVideoBody(input.body, input.modelName)
		if err != nil {
			return input, true, err
		}
		input.body = body
		input.contentType = "application/json"
		return input, true, nil
	}
	// 方舟 Seedream 没有 /images/edits 端点；图生图统一走 /images/generations，
	// 参考图通过 image 参数传递（data:image/<type>;base64,...）。前端画布以
	// multipart 上传参考图，这里转成方舟要求的 JSON body。
	if input.endpoint == "/images/edits" && strings.HasPrefix(strings.ToLower(input.contentType), "multipart/form-data") {
		input.failureLabel = "火山方舟"
		body, err := normalizeArkImageBody(input.body, input.contentType, input.modelName)
		if err != nil {
			return input, true, err
		}
		input.body = body
		input.contentType = "application/json"
		return input, true, nil
	}
	return input, false, nil
}

// normalizeArkImageBody 把画布图生图的 multipart 请求转成方舟 Seedream
// POST /api/v3/images/generations 所需的 JSON。image 字段为 data URL 数组，
// MIME 类型保持小写（方舟要求）。文生图（JSON body）保持原样透传。
func normalizeArkImageBody(body []byte, contentType string, modelName string) ([]byte, error) {
	if !strings.HasPrefix(strings.ToLower(contentType), "multipart/form-data") {
		return body, nil
	}
	_, params, err := mime.ParseMediaType(contentType)
	if err != nil {
		return nil, err
	}
	form, err := multipart.NewReader(bytes.NewReader(body), params["boundary"]).ReadForm(32 << 20)
	if err != nil {
		return nil, err
	}
	defer form.RemoveAll()

	payload := map[string]any{}
	for key, values := range form.Value {
		if len(values) == 0 {
			continue
		}
		if len(values) == 1 {
			payload[key] = values[0]
		} else {
			payload[key] = values
		}
	}
	if strings.TrimSpace(toStringSafe(payload["model"])) == "" && strings.TrimSpace(modelName) != "" {
		payload["model"] = modelName
	}
	// 方舟 Seedream 不支持 n / quality / response_format / output_format 等 OpenAI 字段，
	// 只保留其识别的参数，避免 400。
	for _, key := range []string{"n", "quality", "response_format", "output_format", "stream", "partial_images"} {
		delete(payload, key)
	}

	var images []string
	for _, key := range []string{"image", "image[]", "images"} {
		for _, header := range form.File[key] {
			file, err := header.Open()
			if err != nil {
				return nil, err
			}
			data, err := io.ReadAll(file)
			_ = file.Close()
			if err != nil {
				return nil, err
			}
			if len(data) == 0 {
				continue
			}
			mimeType := strings.ToLower(strings.TrimSpace(strings.Split(header.Header.Get("Content-Type"), ";")[0]))
			if !strings.HasPrefix(mimeType, "image/") {
				// multipart 文件默认 Content-Type 常为 application/octet-stream，
				// 用文件魔数嗅探真实图片类型，仍不是图片则回退 jpeg。
				if detected := strings.ToLower(strings.Split(http.DetectContentType(data), ";")[0]); strings.HasPrefix(detected, "image/") {
					mimeType = detected
				} else {
					mimeType = "image/jpeg"
				}
			}
			images = append(images, "data:"+mimeType+";base64,"+base64.StdEncoding.EncodeToString(data))
		}
	}
	if len(images) > 0 {
		payload["image"] = images
	}
	return json.Marshal(payload)
}

func normalizeArkSeedanceVideoBody(body []byte, modelName string) ([]byte, error) {
	payload := map[string]any{}
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, err
	}
	if id := strings.TrimSpace(toStringSafe(payload["draft_task_id"])); id != "" {
		return json.Marshal(map[string]any{
			"model":      firstNonEmpty(strings.TrimSpace(modelName), strings.TrimSpace(toStringSafe(payload["model"]))),
			"content":    []any{map[string]any{"type": "draft_task", "draft_task": map[string]any{"id": id}}},
			"resolution": "1080p",
			"watermark":  boolLike(payload["video_watermark"]),
		})
	}
	content := []any{map[string]any{"type": "text", "text": strings.TrimSpace(toStringSafe(payload["prompt"]))}}
	for _, url := range readStringSlice(payload["input_reference[]"]) {
		content = append(content, arkSeedanceReference("image", url, "reference_image"))
	}
	if url := strings.TrimSpace(toStringSafe(payload["first_frame_url"])); url != "" {
		content = append(content, arkSeedanceReference("image", url, "first_frame"))
	}
	if url := strings.TrimSpace(toStringSafe(payload["last_frame_url"])); url != "" {
		content = append(content, arkSeedanceReference("image", url, "last_frame"))
	}
	for _, url := range readStringSlice(payload["video_reference[]"]) {
		content = append(content, arkSeedanceReference("video", url, "reference_video"))
	}
	for _, url := range readStringSlice(payload["audio_reference[]"]) {
		content = append(content, arkSeedanceReference("audio", url, "reference_audio"))
	}
	result := map[string]any{
		"model":   firstNonEmpty(strings.TrimSpace(modelName), strings.TrimSpace(toStringSafe(payload["model"]))),
		"content": content,
	}
	if _, ok := payload["seconds"]; ok {
		result["duration"] = readIntPath(payload, "seconds")
	}
	if ratio := strings.TrimSpace(toStringSafe(payload["size"])); ratio != "" {
		result["ratio"] = ratio
	}
	if resolution := strings.TrimSpace(toStringSafe(payload["resolution_name"])); resolution != "" {
		result["resolution"] = resolution
	}
	if value, ok := payload["video_generate_audio"]; ok {
		result["generate_audio"] = boolLike(value)
	}
	if value, ok := payload["video_watermark"]; ok {
		result["watermark"] = boolLike(value)
	}
	if value, ok := payload["draft"]; ok {
		result["draft"] = boolLike(value)
	}
	return json.Marshal(result)
}

func arkSeedanceReference(kind string, url string, role string) map[string]any {
	field := kind + "_url"
	return map[string]any{
		"type": field,
		field:  map[string]any{"url": strings.TrimSpace(url)},
		"role": role,
	}
}
