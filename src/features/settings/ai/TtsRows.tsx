import { GlassInput } from "@/components/glass/input";
import { Row } from "@/features/settings/section";
import type { Setter } from "@/features/settings/ai/fields";
import type { AiConfigFull } from "@/lib/aiConfig";

/**
 * A reader's own read-aloud service.
 *
 * One OpenAI-compatible `/audio/speech` endpoint, one model, one voice. Empty
 * address means off: the service catalogue and the platform's own voices are
 * then all there is, which is what a reader who never configured anything sees.
 *
 * There is no backend selector — unlike image generation, there is only one
 * wire shape worth supporting here, and a selector for one option is a setting
 * nobody can change.
 */
export function TtsRows({ draft, set }: { draft: AiConfigFull; set: Setter }) {
  const on = draft.ttsBaseUrl.trim() !== "";

  return (
    <>
      <Row
        label="自定义语音接口地址"
        hint="OpenAI 兼容的 /audio/speech 地址，填写至 /v1 为止。留空则使用 Edge 与系统语音。"
      >
        <GlassInput
          value={draft.ttsBaseUrl}
          onChange={(event) => set("ttsBaseUrl", event.target.value)}
          placeholder="https://api.openai.com/v1"
          aria-label="自定义语音接口地址"
          spellCheck={false}
        />
      </Row>

      {on && (
        <>
          <Row label="语音 API Key" hint="本地服务通常无需填写。">
            <GlassInput
              type="password"
              value={draft.ttsApiKey}
              onChange={(event) => set("ttsApiKey", event.target.value)}
              placeholder="本地服务请留空"
              aria-label="语音 API Key"
              autoComplete="off"
            />
          </Row>
          <Row label="语音模型" hint="例如 tts-1、gpt-4o-mini-tts，或本地服务提供的模型名称。">
            <GlassInput
              value={draft.ttsModel}
              onChange={(event) => set("ttsModel", event.target.value)}
              placeholder="tts-1"
              aria-label="语音模型"
              spellCheck={false}
            />
          </Row>
          <Row
            label="音色"
            hint="服务可识别的名称，例如 nova、alloy。将单独出现在朗读的音色列表中。"
          >
            <GlassInput
              value={draft.ttsVoice}
              onChange={(event) => set("ttsVoice", event.target.value)}
              placeholder="nova"
              aria-label="音色"
              spellCheck={false}
            />
          </Row>
          <p className="text-text-3 px-5 py-3 text-[11.5px] leading-relaxed">
            自定义接口不提供逐字时间戳，朗读时将整句高亮；语速仍在播放侧调整，调整语速不会触发重新合成。
            修改音色名称或模型后，重新点击朗读即可生效。
          </p>
        </>
      )}
    </>
  );
}
