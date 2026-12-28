/** Empty conversation surface (G-5): hero illustration + example prompts.
 * Extracted verbatim from ConversationView.tsx. */
import { RidgeIllustration } from "../../components/RidgeIllustration.js";

export function EmptyState({ projectName, onExample }: { projectName: string | null; onExample: (text: string) => void }) {
  const examples = [
    "Review this code for edge cases",
    "Help me rewrite this for clarity",
    "Help me plan an implementation",
  ];
  return (
    <div className="empty-state">
      <RidgeIllustration />
      <h1>{projectName ? `Project · ${projectName}` : "What are you working on?"}</h1>
      <div className="examples">
        {examples.map((ex) => (
          <button key={ex} className="example-chip" onClick={() => onExample(ex)}>
            {ex}
          </button>
        ))}
      </div>
    </div>
  );
}
