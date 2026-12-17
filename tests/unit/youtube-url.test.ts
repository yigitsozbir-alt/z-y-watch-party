import { describe, expect, it } from "vitest";
import { formatTime, parseTimeParam, parseYouTube } from "../../src/lib/youtube-url";

const ID = "dQw4w9WgXcQ";

describe("parseYouTube", () => {
  it.each([
    [`https://www.youtube.com/watch?v=${ID}`, 0],
    [`https://youtube.com/watch?v=${ID}&t=90`, 90],
    [`https://m.youtube.com/watch?v=${ID}&t=1m30s`, 90],
    [`https://music.youtube.com/watch?v=${ID}&list=RD${ID}`, 0],
    [`https://youtu.be/${ID}`, 0],
    [`https://youtu.be/${ID}?si=abcDEF&t=42`, 42],
    [`youtu.be/${ID}?t=1h2m3s`, 3723],
    [`www.youtube.com/watch?v=${ID}`, 0],
    [`https://www.youtube.com/shorts/${ID}`, 0],
    [`https://www.youtube.com/embed/${ID}?start=15`, 15],
    [`https://www.youtube.com/live/${ID}?feature=share`, 0],
    [`https://www.youtube-nocookie.com/embed/${ID}`, 0],
    [`https://www.youtube.com/watch?v=${ID}#t=2m`, 120],
    [`  ${ID}  `, 0],
  ])("%s", (input, start) => {
    expect(parseYouTube(input)).toEqual({ id: ID, start });
  });

  it.each([
    "",
    "hello",
    "https://vimeo.com/123456",
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/channel/UC123",
    "https://evil.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ",
    "javascript:alert(1)",
  ])("rejects %s", (input) => {
    expect(parseYouTube(input)).toBeNull();
  });
});

describe("time helpers", () => {
  it("parses t= formats", () => {
    expect(parseTimeParam("75")).toBe(75);
    expect(parseTimeParam("75s")).toBe(75);
    expect(parseTimeParam("2m")).toBe(120);
    expect(parseTimeParam("1h")).toBe(3600);
    expect(parseTimeParam("abc")).toBe(0);
    expect(parseTimeParam(null)).toBe(0);
  });

  it("formats clock times", () => {
    expect(formatTime(0)).toBe("0:00");
    expect(formatTime(65.9)).toBe("1:05");
    expect(formatTime(3725)).toBe("1:02:05");
    expect(formatTime(Number.NaN)).toBe("0:00");
  });
});
