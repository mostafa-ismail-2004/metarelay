import { Fragment, type ReactNode } from "react";

function renderInline(text: string): ReactNode[] {
  const tokens: ReactNode[] = [];
  const regex =
    /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*|(?<![a-zA-Z0-9_])_[^_\s][^_]*_(?![a-zA-Z0-9_]))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      tokens.push(<code key={key++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      tokens.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (
      (token.startsWith("*") && token.endsWith("*")) ||
      (token.startsWith("_") && token.endsWith("_"))
    ) {
      tokens.push(<em key={key++}>{token.slice(1, -1)}</em>);
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push(text.slice(lastIndex));
  }
  return tokens;
}

export function MarkdownPreview({
  content,
  emptyText = "No Markdown content yet.",
}: {
  content: string;
  emptyText?: string;
}) {
  const lines = content.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let key = 0;
  let codeLines: string[] | null = null;
  let listType: "ul" | "ol" | null = null;
  let listItems: ReactNode[] = [];
  let quoteLines: string[] = [];

  const flushList = () => {
    if (!listType) return;
    if (listType === "ul") {
      blocks.push(<ul key={key++}>{listItems}</ul>);
    } else {
      blocks.push(<ol key={key++}>{listItems}</ol>);
    }
    listType = null;
    listItems = [];
  };

  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    blocks.push(
      <blockquote key={key++}>
        {quoteLines.map((q, idx) => (
          <p key={idx}>{renderInline(q)}</p>
        ))}
      </blockquote>,
    );
    quoteLines = [];
  };

  for (const line of lines) {
    if (line.startsWith("```")) {
      flushList();
      flushQuote();
      if (codeLines === null) {
        codeLines = [];
      } else {
        blocks.push(<pre key={key++}>{codeLines.join("\n")}</pre>);
        codeLines = null;
      }
      continue;
    }

    if (codeLines !== null) {
      codeLines.push(line);
      continue;
    }

    if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) {
      flushList();
      flushQuote();
      blocks.push(<hr key={key++} />);
      continue;
    }

    const quoteMatch = line.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      flushList();
      quoteLines.push(quoteMatch[1]);
      continue;
    }

    flushQuote();

    const bullet = line.match(/^\s*(?:([-*])|(\d+\.))\s+(.+)$/);
    if (bullet) {
      const nextType = bullet[1] ? "ul" : "ol";
      if (listType && listType !== nextType) {
        flushList();
      }
      listType = nextType;
      listItems.push(<li key={key++}>{renderInline(bullet[3])}</li>);
      continue;
    }

    flushList();

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      if (level === 1) {
        blocks.push(<h3 key={key++}>{renderInline(heading[2])}</h3>);
      } else {
        blocks.push(<h4 key={key++}>{renderInline(heading[2])}</h4>);
      }
      continue;
    }

    if (line.trim()) {
      blocks.push(
        <p key={key++}>
          <Fragment>{renderInline(line)}</Fragment>
        </p>,
      );
    }
  }

  flushQuote();
  flushList();
  if (codeLines !== null) {
    blocks.push(<pre key={key++}>{codeLines.join("\n")}</pre>);
  }

  return (
    <div className="markdown">
      {blocks.length > 0 ? blocks : <p className="muted">{emptyText}</p>}
    </div>
  );
}
