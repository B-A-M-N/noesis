/** Mid-run steering input (G-5). Extracted verbatim from
 * ConversationView.tsx. */
import { useState } from "react";

export function SteerBox({ onSteer }: { onSteer: (text: string) => void }) {
  const [text, setText] = useState("");
  return (
    <>
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Steer the run…"
        aria-label="Steer the run"
        maxLength={4000}
        style={{ flex: 1, fontSize: 12, padding: "4px 6px" }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && text.trim()) {
            onSteer(text);
            setText("");
          }
        }}
      />
      <button
        type="button"
        style={{ fontSize: 12 }}
        onClick={() => { if (text.trim()) { onSteer(text); setText(""); } }}
        disabled={text.trim() === ""}
        aria-label="Send steering"
      >
        Steer
      </button>
    </>
  );
}
