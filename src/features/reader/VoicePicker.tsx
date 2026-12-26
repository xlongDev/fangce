import { useState, type ReactNode } from "react";
import { Check, GenderFemale, GenderMale } from "@phosphor-icons/react";

import { cn } from "@/lib/cn";

import {
  DEFAULT_VOICE_NAME,
  bookLangVoices,
  defaultVoiceMissing,
  languageName,
  voiceGroups,
  voiceZhName,
  type Voice,
  type VoiceGender,
} from "./voice";

/**
 * The read-aloud voice list, shared by the player and the audiobook export.
 *
 * Both surfaces ask the same question — “who should speak this book?” — and
 * used to answer it with different lists: the player had the full picker, the
 * export dialog one grey box naming whatever the player happened to be on.
 * The catalogue, its language lead and its grouped rows are one thing, so the
 * rows live here and the two hosts only supply the voices they can actually
 * export. (Export filters out system voices: only Edge and the reader's own
 * service have a Rust synthesis path.)
 *
 * The list still reads exactly as it did in the player: engine heading, then
 * language, then voices with the Chinese name leading, the category on the
 * right and a check that keeps its slot on every row.
 */

/** One choice in a drill-down. Exported because 语速 and 定时关闭 use the same
 *  chip and there is no reason for two copies to drift. */
export function Chip({
  active,
  onClick,
  children,
  className,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "press focus-visible:focus-ring shrink-0 rounded-full px-3 py-1.5 text-[12px] font-medium",
        className,
        // Both states are lit panes now: the accent choice carries the liquid
        // material the rest of the app uses, and the resting choices keep the
        // same rim and specular wash instead of a flat surface fill.
        active ? "glass-accent-liquid" : "glass-liquid text-text-2 hover:text-text-1",
      )}
    >
      {children}
    </button>
  );
}

/** The ♀ / ♂ beside a voice. Un-tagged voices keep an empty slot so the names
 *  stay in one column rather than guessing a gender. */
function GenderMark({ gender }: { gender: VoiceGender | null }) {
  if (gender === null) return <span aria-hidden className="size-3 shrink-0" />;
  const Icon = gender === "female" ? GenderFemale : GenderMale;
  return (
    <span className={cn("shrink-0", gender === "female" ? "text-voice-female" : "text-voice-male")}>
      <Icon size={13} weight="bold" aria-hidden />
      <span className="sr-only">{gender === "female" ? "女声" : "男声"}</span>
    </span>
  );
}

export interface VoicePickerProps {
  /** The voices this host can use. */
  voices: readonly Voice[];
  /** The resolved id (`Voice.uri`) of the current pick. */
  activeUri: string | null;
  bookLanguage: string | null;
  edgeError?: string | null;
  onVoice: (uri: string) => void;
  onReloadVoices?: () => void;
  /** Height/scroll belongs to the host: the player gives it the sentence
   *  stack's pane, the dialog caps it so the actions stay reachable. */
  className?: string;
}

export function VoicePicker({
  voices,
  activeUri,
  bookLanguage,
  edgeError = null,
  onVoice,
  onReloadVoices,
  className,
}: VoicePickerProps) {
  const [allLangs, setAllLangs] = useState(false);
  const bookVoices = bookLangVoices(voices, bookLanguage);
  const groups = voiceGroups(bookVoices !== null && !allLangs ? bookVoices : voices);
  const missingDefault = defaultVoiceMissing(voices);

  return (
    <div className={cn("flex min-h-0 flex-col", className)}>
      {edgeError !== null ? (
        <p className="text-text-3 mb-2 text-[12px] leading-relaxed">
          {edgeError}
          {onReloadVoices !== undefined && (
            <button
              type="button"
              onClick={onReloadVoices}
              className="focus-visible:focus-ring text-accent ml-1 underline"
            >
              重试
            </button>
          )}
        </p>
      ) : (
        missingDefault && (
          <p className="text-text-3 mb-2 text-[12px] leading-relaxed">
            没有找到 {DEFAULT_VOICE_NAME}，朗读会用下面选中的语音；连上网络即可使用 Edge
            在线语音里的 {DEFAULT_VOICE_NAME}。
          </p>
        )
      )}
      {bookVoices !== null && (
        <div className="mb-2 flex gap-1.5">
          <Chip active={!allLangs} onClick={() => setAllLangs(false)}>
            {languageName(bookLanguage ?? "")}
          </Chip>
          <Chip active={allLangs} onClick={() => setAllLangs(true)}>
            全部语言
          </Chip>
        </div>
      )}
      <div className="border-hairline min-h-0 flex-1 overflow-y-auto border-t py-1">
        {groups.map((group, groupAt) => (
          <section
            key={group.engine}
            className={cn(groupAt > 0 && "border-hairline mt-2 border-t")}
          >
            <p className="text-text-3 px-2 pt-2 pb-1 text-[11px] font-medium">{group.label}</p>
            {group.sections.map((section) => (
              <div key={section.lang}>
                <p className="text-text-2 px-2 pt-2 pb-0.5 text-[11.5px] font-medium">
                  {section.label}
                </p>
                {section.voices.map((row) => {
                  const picked = row.uri === activeUri;
                  const zh = voiceZhName(row.name);
                  return (
                    <button
                      key={row.uri}
                      type="button"
                      onClick={() => onVoice(row.uri)}
                      aria-current={picked || undefined}
                      className="press focus-visible:focus-ring hover:bg-surface-2 flex w-full items-center gap-2 rounded-xs px-2 py-2 text-left"
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        <GenderMark gender={row.gender} />
                        <span
                          className={cn(
                            "truncate text-[12px]",
                            picked ? "text-accent font-medium" : "text-text-1",
                          )}
                        >
                          {zh ?? row.name}
                        </span>
                        {zh !== null && (
                          <span className="text-text-3 shrink-0 truncate text-[11px]">
                            {row.name}
                          </span>
                        )}
                      </span>
                      {row.categories !== "" && row.categories !== "General" && (
                        <span className="text-text-3 shrink-0 text-[11px]">{row.categories}</span>
                      )}
                      <span className="text-accent grid size-3.5 shrink-0 place-items-center">
                        {picked && <Check size={12} weight="bold" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}
