package handler

import "testing"

// qnaigc/七牛 Kling v3 轮询返回的视频地址位于 task_result.videos[0].url。
// findFirstHTTPURL 需递归到 task_result，parseVideoTaskPayload 才能填出 video_url。
func TestParseVideoTaskPayloadKlingV3TaskResult(t *testing.T) {
	payload := []byte(`{
		"id":"qvideo-abc",
		"object":"video",
		"model":"kling-v3",
		"status":"completed",
		"task_result":{"videos":[{"id":"qvideo-abc-1","url":"https://aitoken-video.qnaigc.com/path/1.mp4?token=abc","duration":"5"}]}
	}`)
	got := parseVideoTaskPayload(payload, "kling-v3")
	if got.Status != "completed" {
		t.Fatalf("status = %q, want completed", got.Status)
	}
	if got.VideoURL != "https://aitoken-video.qnaigc.com/path/1.mp4?token=abc" {
		t.Fatalf("VideoURL = %q, want task_result.videos[0].url", got.VideoURL)
	}
}
