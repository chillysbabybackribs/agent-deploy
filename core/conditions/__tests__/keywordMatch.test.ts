import { keywordMatchCondition } from "../keywordMatch";

describe("keywordMatch condition", () => {
  it("should have type keyword_match", () => {
    expect(keywordMatchCondition.type).toBe("keyword_match");
  });

  it("should return true when keyword found in event data subject", () => {
    const result = keywordMatchCondition.evaluate(
      { keyword: "urgent", field: "subject" },
      { id: "e1", data: { subject: "Urgent: check this" }, timestamp: new Date() }
    );
    expect(result).toBe(true);
  });

  it("should return false when keyword not found", () => {
    const result = keywordMatchCondition.evaluate(
      { keyword: "urgent", field: "subject" },
      { id: "e1", data: { subject: "Hello friend" }, timestamp: new Date() }
    );
    expect(result).toBe(false);
  });

  it("should be case-insensitive", () => {
    const result = keywordMatchCondition.evaluate(
      { keyword: "URGENT", field: "subject" },
      { id: "e1", data: { subject: "this is urgent" }, timestamp: new Date() }
    );
    expect(result).toBe(true);
  });
});
