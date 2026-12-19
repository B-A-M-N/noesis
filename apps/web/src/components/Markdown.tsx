import { isValidElement, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeHighlight from "rehype-highlight";

const schema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [...(defaultSchema.attributes?.code ?? []), ["className", /^language-/]],
  },
};

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return "";
}

function extractLanguage(children: ReactNode): string {
  const first = Array.isArray(children) ? children[0] : children;
  if (isValidElement<{ className?: string }>(first) && typeof first.props.className === "string") {
    const match = first.props.className.match(/language-([a-zA-Z0-9_+-]+)/);
    if (match?.[1]) return match[1];
  }
  return "code";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const lang = extractLanguage(children);
  const raw = extractText(children);
  const lineCount = Math.max(1, raw.replace(/\n$/, "").split("\n").length);
  const lineNumbers = Array.from({ length: lineCount }, (_, i) => String(i + 1)).join("\n");

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(raw);
      setCopyError(false);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopyError(true);
      window.setTimeout(() => setCopyError(false), 2000);
    }
  };

  return (
    <figure className="code-block">
      <figcaption className="code-block-header">
        <span className="code-block-lang">{lang}</span>
        <button
          type="button"
          className="code-copy-btn"
          onClick={() => void handleCopy()}
          aria-label={`Copy ${lang} code`}
        >
          {copied ? "Copied" : copyError ? "Copy failed" : "Copy code"}
        </button>
      </figcaption>
      <div className="code-block-body">
        <span className="code-line-numbers" aria-hidden="true">
          {lineNumbers}
        </span>
        <pre>{children}</pre>
      </div>
    </figure>
  );
}

export function Markdown({ text }: { text: string }) {
  const components = useMemo(
    () => ({
      pre: ({ children }: { children?: ReactNode }) => <CodeBlock>{children}</CodeBlock>,
      table: ({ children }: { children?: ReactNode }) => (
        <div className="table-scroll">
          <table>{children}</table>
        </div>
      ),
      a: ({ href, children }: { href?: string; children?: ReactNode }) => (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      ),
      img: ({ src, alt }: { src?: string; alt?: string }) => (
        <img src={src} alt={alt ?? ""} loading="lazy" style={{ maxWidth: "100%" }} />
      ),
    }),
    [],
  );

  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[
        [rehypeSanitize, schema],
        [rehypeHighlight, { detect: true, ignoreMissing: true }],
      ]}
      components={components}
    >
      {text}
    </ReactMarkdown>
  );
}
