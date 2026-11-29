import { describe, expect, it } from "vitest";
import { messages } from "./messages.js";

const TITLE = "A_B *C* [D](x)";

describe("daily check messages (R7.1, R8.1, R8.3, R11.2)", () => {
  it("completeUnfollowed names the title and says it is no longer followed", () => {
    expect(messages.completeUnfollowed("T")).toBe("“T” is complete, so I'm no longer following it.");
  });

  it("noLongerOnAo3 names the title and says the Kindle copy stays", () => {
    expect(messages.noLongerOnAo3("T")).toBe(
      "“T” is no longer on AO3, so I'm no longer following it. The copy on your Kindle stays.",
    );
  });

  it("keeps titles literally, as plain text", () => {
    for (const text of [messages.completeUnfollowed(TITLE), messages.noLongerOnAo3(TITLE)]) {
      expect(text).toContain(`“${TITLE}”`);
      expect(text).not.toContain("\\");
    }
  });
});
