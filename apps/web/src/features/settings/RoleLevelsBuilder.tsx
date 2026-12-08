import { Button, OwnerChip, Tag, TextAreaField, XIcon } from "@dopusk/ui";
import { useState } from "react";
import { useI18n } from "../../lib/i18n";

const MIN_ROLE_LEVELS = 2;
const MAX_ROLE_LEVELS = 12;

interface RoleLevelsIssue {
  id: string;
  message: string;
}

// The draft of the editor: the committed synonyms of every level and the text typed in its input.
export interface RoleLevelsDraft {
  levels: string[][];
  inputs: string[];
}

function toWords(text: string): string[] {
  return text
    .split(",")
    .map((word) => word.trim())
    .filter(Boolean);
}

// One level per line from the lowest; the synonyms on a line are separated by commas.
// An empty line is an empty level, and empty text is one empty level.
function parseRoleLevels(text: string): string[][] {
  return text.split(/\r?\n/).map(toWords);
}

function serializeRoleLevels(levels: readonly (readonly string[])[]): string {
  return levels.map((words) => words.join(", ")).join("\n");
}

// The synonyms of a level as they are saved: the committed ones, then those typed in its input.
function levelWords(words: readonly string[], input: string): string[] {
  return [...words, ...toWords(input).filter((word) => !words.includes(word))];
}

export function roleLevelDraft(levels: readonly (readonly string[])[]): RoleLevelsDraft {
  return { levels: levels.map((words) => [...words]), inputs: levels.map(() => "") };
}

// A synonym typed in an input but not committed yet is saved with its level as well.
export function roleLevelWords(draft: RoleLevelsDraft): string[][] {
  return draft.levels.map((words, index) => levelWords(words, draft.inputs[index] ?? ""));
}

// `levels.N` names level N and `levels.N.M` its M-th synonym, both zero-based.
export function roleLevelIssueTarget(path: string): { level: number; word?: number } | undefined {
  const match = /^levels\.(\d+)(?:\.(\d+))?$/.exec(path);
  if (!match?.[1]) return undefined;
  return { level: Number(match[1]), word: match[2] === undefined ? undefined : Number(match[2]) };
}

export function roleLevelDomId(baseId: string, level: number, word?: number): string {
  return word === undefined ? `${baseId}-${level}` : `${baseId}-${level}-${word}`;
}

function LevelNumber({ number }: { number: number }) {
  return (
    <span className="rl-num" aria-hidden="true">
      {number}
    </span>
  );
}

export function RoleLevelsList({ levels }: { levels: readonly (readonly string[])[] }) {
  const { t } = useI18n();
  return (
    <ol className="rl-list" aria-label={t("hierarchy.levels.title")}>
      {levels.map((words, index) => (
        <li key={index} className="rl-step sunk">
          <LevelNumber number={index + 1} />
          <div className="rl-chips">
            {words.map((word, wordIndex) => (
              <Tag key={wordIndex}>{word}</Tag>
            ))}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function RoleLevelsText({
  id,
  draft,
  error,
  onChange,
}: {
  id: string;
  draft: RoleLevelsDraft;
  error: string | undefined;
  onChange: (draft: RoleLevelsDraft) => void;
}) {
  const { t } = useI18n();
  // The text stays as typed; every change is parsed into the shared draft.
  const [text, setText] = useState(() => serializeRoleLevels(roleLevelWords(draft)));
  return (
    <TextAreaField
      id={id}
      label={t("hierarchy.levels.title")}
      rows={8}
      hint={t("hierarchy.levels.hint")}
      error={error}
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        onChange(roleLevelDraft(parseRoleLevels(event.target.value)));
      }}
      spellCheck={false}
    />
  );
}

function WordChip({
  word,
  number,
  bad,
  domId,
  onRemove,
}: {
  word: string;
  number: number;
  bad: boolean;
  domId: string;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const chip = (
    <OwnerChip
      label={word}
      removeLabel={t("hierarchy.levels.removeWord", { word, number })}
      onRemove={onRemove}
    />
  );
  return bad ? (
    <span id={domId} className="rl-word bad" tabIndex={-1}>
      {chip}
    </span>
  ) : (
    <span className="rl-word">{chip}</span>
  );
}

// The issues of one level: the level itself, its committed synonyms and the text typed in its input.
function levelIssues(
  issues: readonly RoleLevelsIssue[],
  inputId: string,
  committed: number,
): {
  message: string | undefined;
  inputError: string | undefined;
  badWords: ReadonlySet<number>;
  typed: { word: number } | undefined;
} {
  const prefix = `${inputId}-`;
  const own = issues.filter((issue) => issue.id === inputId);
  const synonyms = issues
    .filter((issue) => issue.id.startsWith(prefix))
    .map((issue) => ({ message: issue.message, word: Number(issue.id.slice(prefix.length)) }));
  const typed = synonyms.find(({ word }) => word >= committed);
  return {
    message: own[0]?.message ?? synonyms[0]?.message,
    inputError: own[0]?.message ?? typed?.message,
    badWords: new Set(synonyms.filter(({ word }) => word < committed).map(({ word }) => word)),
    typed,
  };
}

function swap<T>(items: readonly T[], first: number, second: number): T[] {
  const a = items[first];
  const b = items[second];
  if (a === undefined || b === undefined) return [...items];
  return items.map((item, index) => (index === first ? b : index === second ? a : item));
}

interface RoleLevelsBuilderProps {
  id: string;
  draft: RoleLevelsDraft;
  issues: readonly RoleLevelsIssue[];
  onChange: (draft: RoleLevelsDraft) => void;
}

export function RoleLevelsBuilder({ id, draft, issues, onChange }: RoleLevelsBuilderProps) {
  const { t } = useI18n();
  const { levels, inputs } = draft;
  const at = (index: number) => levels[index] ?? [];
  const typed = (index: number) => inputs[index] ?? "";

  const setLevel = (index: number, words: string[], input: string) =>
    onChange({
      levels: levels.map((current, i) => (i === index ? words : current)),
      inputs: inputs.map((current, i) => (i === index ? input : current)),
    });
  const commit = (index: number) => {
    if (typed(index) === "") return;
    setLevel(index, levelWords(at(index), typed(index)), "");
  };
  const removeWord = (index: number, word: string) =>
    setLevel(
      index,
      at(index).filter((item) => item !== word),
      typed(index),
    );
  const move = (index: number, offset: -1 | 1) => {
    const target = index + offset;
    if (target < 0 || target >= levels.length) return;
    onChange({ levels: swap(levels, index, target), inputs: swap(inputs, index, target) });
  };
  const removeLevel = (index: number) =>
    onChange({
      levels: levels.filter((_, i) => i !== index),
      inputs: inputs.filter((_, i) => i !== index),
    });
  const addLevel = () => onChange({ levels: [...levels, []], inputs: [...inputs, ""] });
  const general = issues.find((issue) => issue.id === id)?.message;
  const generalErrorId = `${id}-error`;

  return (
    <fieldset
      id={id}
      tabIndex={-1}
      aria-label={t("hierarchy.levels.title")}
      aria-describedby={general ? generalErrorId : undefined}
      className="m-0 min-w-0 border-0 p-0 col gap-ui-12"
    >
      <ol className="rl-list">
        {levels.map((words, index) => {
          const number = index + 1;
          const inputId = roleLevelDomId(id, index);
          const errorId = `${inputId}-error`;
          const {
            message,
            inputError,
            badWords,
            typed: typedIssue,
          } = levelIssues(issues, inputId, words.length);

          return (
            <li key={index} className={message ? "rl-step item-err-box" : "rl-step sunk"}>
              <LevelNumber number={number} />
              <div className="rl-chips">
                {words.map((word, wordIndex) => (
                  <WordChip
                    key={wordIndex}
                    word={word}
                    number={number}
                    domId={roleLevelDomId(id, index, wordIndex)}
                    bad={badWords.has(wordIndex)}
                    onRemove={() => removeWord(index, word)}
                  />
                ))}
                <div
                  className="rl-add"
                  id={typedIssue ? roleLevelDomId(id, index, typedIssue.word) : undefined}
                  tabIndex={typedIssue ? -1 : undefined}
                >
                  <div className={inputError ? "fld c bad" : "fld c"}>
                    <input
                      id={inputId}
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={t("hierarchy.levels.wordPlaceholder")}
                      aria-label={t("hierarchy.levels.wordLabel", { number })}
                      aria-invalid={inputError ? true : undefined}
                      aria-describedby={inputError ? errorId : undefined}
                      value={typed(index)}
                      onChange={(event) => setLevel(index, at(index), event.target.value)}
                      onBlur={() => commit(index)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === ",") {
                          event.preventDefault();
                          commit(index);
                        }
                      }}
                    />
                  </div>
                  <Button
                    variant="tertiary"
                    iconOnly
                    aria-label={t("hierarchy.levels.addWord", { number })}
                    disabled={toWords(typed(index)).length === 0}
                    onClick={() => commit(index)}
                  >
                    +
                  </Button>
                </div>
              </div>
              <div className="acts rl-ctl">
                <Button
                  variant="tertiary"
                  iconOnly
                  aria-label={t("hierarchy.levels.moveUp", { number })}
                  disabled={index === 0}
                  onClick={() => move(index, -1)}
                >
                  ↑
                </Button>
                <Button
                  variant="tertiary"
                  iconOnly
                  aria-label={t("hierarchy.levels.moveDown", { number })}
                  disabled={index === levels.length - 1}
                  onClick={() => move(index, 1)}
                >
                  ↓
                </Button>
                <Button
                  variant="tertiary"
                  iconOnly
                  aria-label={t("hierarchy.levels.remove", { number })}
                  disabled={levels.length <= MIN_ROLE_LEVELS}
                  onClick={() => removeLevel(index)}
                >
                  <XIcon />
                </Button>
              </div>
              {message ? (
                <span id={errorId} className="hint err-tx rl-error">
                  {message}
                </span>
              ) : null}
            </li>
          );
        })}
      </ol>
      <div className="col gap-ui-8">
        <div>
          <Button
            variant="secondary"
            disabled={levels.length >= MAX_ROLE_LEVELS}
            onClick={addLevel}
          >
            <span aria-hidden="true">+</span>
            {t("hierarchy.levels.add")}
          </Button>
        </div>
        <span className="hint">{t("hierarchy.levels.builderHint")}</span>
      </div>
      {general ? (
        <span id={generalErrorId} className="hint err-tx">
          {general}
        </span>
      ) : null}
    </fieldset>
  );
}
