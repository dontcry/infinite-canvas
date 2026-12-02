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

// 硅基流动图生图专用模型：上游没有 /images/edits 端点（404），
// 必须走 /images/generations，参考图以 image=<data URL> 传递。
var siliconImageModels = map[string]bool{
	"Qwen/Qwen-Image-Edit":     true,
	"Qwen/Qwen-Image-Edit-2509": true,
}

func isSiliconImageChannel(channel model.ModelChannel) bool {
	return strings.Contains(strings.ToLower(strings.TrimSpace(channel.BaseURL)), "api.siliconflow.cn")
}

func isSiliconImageModel(modelName string) bool {
	return siliconImageModels[strings.TrimSpace(modelName)]
}

// prepareSiliconImageRequest 把画布图生图 multipart 转成硅基可识别的 JSON。
func prepareSiliconImageRequest(input aiProtocolRequest) (aiProtocolRequest, bool, error) {
	if !isSiliconImageChannel(input.channel) || !isSiliconImageModel(input.modelName) {
		return input, false, nil
	}
	if input.endpoint != "/images/edits" {
		return input, false, nil
	}
	input.failureLabel = "硅基流动"
	body, err := normalizeSiliconImageBody(input.body, input.contentType, input.modelName)
	if err != nil {
		return input, true, err
	}
	input.body = body
	input.contentType = "application/json"
	return input, true, nil
}

// normalizeSiliconImageBody 把 multipart（image 文件 + model/prompt/size）转成
// 硅基 /images/generations 的 JSON body：image 为单个 data URL 字符串。
func normalizeSiliconImageBody(body []byte, contentType string, modelName string) ([]byte, error) {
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
	// 硅基 Qwen-Edit 不接受 OpenAI 专有字段，避免 400。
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
		payload["image"] = images[0]
		if len(images) > 1 {
			payload["image_urls"] = images
		}
	}
	return json.Marshal(payload)
}
