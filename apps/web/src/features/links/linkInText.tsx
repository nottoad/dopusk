import type { ReactNode } from "react";

export function linkInText(template: string, placeholder: string, content: ReactNode): ReactNode {
  const marker = `{${placeholder}}`;
  const start = template.indexOf(marker);
  if (start === -1) return template;

  return (
    <>
      {template.slice(0, start)}
      {content}
      {template.slice(start + marker.length)}
    </>
  );
}
