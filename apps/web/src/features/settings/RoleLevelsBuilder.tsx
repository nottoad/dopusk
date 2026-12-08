import { Button, OwnerChip, Tag, XIcon } from "@dopusk/ui";
import { useState } from "react";
import { useI18n } from "../../lib/i18n";

const MIN_ROLE_LEVELS = 2;
const MAX_ROLE_LEVELS = 12;

interface RoleLevelsIssue {
  id: string;
  message: string;
}

function toWords(text: string): string[] {
  return text
    .split(",")
    .map((word) => word.trim())
    .filter(Boolean);
}

// One level per line from the lowest; the synonyms on a line are separated by commas.
// An empty line is an empty level, so a level added in the builder survives the text mode.
export function parseRoleLevels(text: string): string[][] {
  return text.trim().length === 0 ? [] : text.split(/\r?\n/).map(toWords);
}

export function serializeRoleLevels(levels: readonly (readonly string[])[]): string {
  return levels.map((words) => words.join(", ")).join("\n");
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

interface RoleLevelsBuilderProps {
  id: string;
  levels: string[][];
  issues: readonly RoleLevelsIssue[];
  onChange: (levels: string[][]) => void;
}

// The synonym drafts follow their level, so an uncommitted word survives reordering.
export function RoleLevelsBuilder({ id, levels, issues, onChange }: RoleLevelsBuilderProps) {
  const { t } = useI18n();
  const [drafts, setDrafts] = useState<string[]>(() => levels.map(() => ""));

  const commit = (nextLevels: string[][], nextDrafts: string[]) => {
    setDrafts(nextDrafts);
    onChange(nextLevels);
  };

  const addWords = (index: number) => {
    const current = levels[index] ?? [];
    const words = toWords(drafts[index] ?? "").filter((word) => !current.includes(word));
    if (words.length === 0) return;
    commit(
      levels.map((level, i) => (i === index ? [...current, ...words] : level)),
      drafts.map((draft, i) => (i === index ? "" : draft)),
    );
  };

  const removeWord = (index: number, word: string) => {
    const current = levels[index] ?? [];
    commit(
      levels.map((words, i) => (i === index ? current.filter((item) => item !== word) : words)),
      drafts,
    );
  };

  const move = (index: number, offset: -1 | 1) => {
    const target = index + offset;
    const level = levels[index];
    const neighbor = levels[target];
    if (!level || !neighbor) return;
    commit(
      levels.map((words, i) => (i === index ? neighbor : i === target ? level : words)),
      drafts.map((draft, i) =>
        i === index ? (drafts[target] ?? "") : i === target ? (drafts[index] ?? "") : draft,
      ),
    );
  };

  const removeLevel = (index: number) => {
    commit(
      levels.filter((_, i) => i !== index),
      drafts.filter((_, i) => i !== index),
    );
  };

  const addLevel = () => commit([...levels, []], [...drafts, ""]);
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
          const error = issues.find(
            (issue) => issue.id === inputId || issue.id.startsWith(`${inputId}-`),
          )?.message;
          const draft = drafts[index] ?? "";

          return (
            <li key={index} className={error ? "rl-step item-err-box" : "rl-step sunk"}>
              <LevelNumber number={number} />
              <div className="rl-chips">
                {words.map((word, wordIndex) => (
                  <WordChip
                    key={wordIndex}
                    word={word}
                    number={number}
                    domId={roleLevelDomId(id, index, wordIndex)}
                    bad={issues.some((issue) => issue.id === roleLevelDomId(id, index, wordIndex))}
                    onRemove={() => removeWord(index, word)}
                  />
                ))}
                <div className="rl-add">
                  <div className={error ? "fld c bad" : "fld c"}>
                    <input
                      id={inputId}
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={t("hierarchy.levels.wordPlaceholder")}
                      aria-label={t("hierarchy.levels.wordLabel", { number })}
                      aria-invalid={error ? true : undefined}
                      aria-describedby={error ? errorId : undefined}
                      value={draft}
                      onChange={(event) =>
                        setDrafts(
                          drafts.map((current, i) => (i === index ? event.target.value : current)),
                        )
                      }
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === ",") {
                          event.preventDefault();
                          addWords(index);
                        }
                      }}
                    />
                  </div>
                  <Button
                    variant="tertiary"
                    iconOnly
                    aria-label={t("hierarchy.levels.addWord", { number })}
                    disabled={toWords(draft).length === 0}
                    onClick={() => addWords(index)}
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
              {error ? (
                <span id={errorId} className="hint err-tx rl-error">
                  {error}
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
