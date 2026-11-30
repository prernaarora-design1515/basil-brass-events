import { describe, it, expect } from "vitest";
import { interpretReply, normalizeDietary, normalizeRsvp, scanDietary } from "../src/lib/engine/interpret";

describe("normalizeRsvp (structured input)", () => {
  it("accepts a valid record and normalises dietary labels", () => {
    const r = normalizeRsvp({ attendance: "yes", plus_ones: 2, dietary: ["Veg", "Nut Allergy", "none"], plus_one_dietary: ["VEGAN"] });
    expect(r).toEqual({
      ok: true,
      value: { attendance: "YES", plus_ones: 2, dietary: ["vegetarian", "nut-allergy"], plus_one_dietary: ["vegan"], raw_text: undefined },
    });
  });
  it("maps synonyms", () => {
    for (const [a, e] of [["attending", "YES"], ["declined", "NO"], ["opt-out", "OPT_OUT"], ["tentative", "MAYBE"]] as const)
      expect(normalizeRsvp({ attendance: a })).toMatchObject({ ok: true, value: { attendance: e } });
  });
  it("treats missing plus_ones as null (unspecified), not 0", () => {
    expect(normalizeRsvp({ attendance: "YES" })).toMatchObject({ ok: true, value: { plus_ones: null } });
  });
  it.each([
    [null], ["yes"], [[]], [{}], [{ attendance: "banana" }], [{ attendance: "YES", plus_ones: -1 }],
    [{ attendance: "YES", plus_ones: 1.5 }], [{ attendance: "YES", plus_ones: 99 }], [{ attendance: "YES", plus_ones: "two" }],
    [{ attendance: "YES", dietary: "vegan" }], [{ attendance: "YES", dietary: [1] }],
  ])("rejects malformed input %j with an explicit error", (bad) => {
    const r = normalizeRsvp(bad);
    expect(r.ok).toBe(false);
  });
  it("accepts numeric strings for plus_ones", () => {
    expect(normalizeRsvp({ attendance: "YES", plus_ones: "2" })).toMatchObject({ ok: true, value: { plus_ones: 2 } });
  });
});

describe("dietary", () => {
  it("maps common phrases to canonical labels", () => {
    expect(scanDietary("I'm vegetarian and allergic to peanuts")).toEqual(["vegetarian", "nut-allergy"]);
    expect(scanDietary("gluten free please")).toEqual(["gluten-free"]);
    expect(scanDietary("she is vegan")).toEqual(["vegan"]);
    expect(scanDietary("Jain food")).toEqual(["jain"]);
    expect(scanDietary("we eat non-veg")).toEqual([]); // non-veg is not a restriction
    expect(scanDietary("no pork")).toEqual(["no-pork"]);
  });
  it("keeps unknown requirements verbatim (lowercased) instead of dropping them", () => {
    expect(normalizeDietary(["Sulphite allergy"])).toEqual(["sulphite allergy"]);
  });
  it("drops none-style answers and dedupes", () => {
    expect(normalizeDietary(["None", "n/a", "veg", "vegetarian"])).toEqual(["vegetarian"]);
  });
});

describe("interpretReply (rule-based fallback)", () => {
  const att = (t: string) => interpretReply(t).attendance;
  it("clear yes", () => {
    for (const t of ["Yes", "Yes, I'll be there!", "Count me in", "Definitely coming", "Confirmed", "Can't wait to see you all!"])
      expect(att(t)).toBe("YES");
  });
  it("clear no", () => {
    for (const t of ["No", "No, sorry", "Can't make it, unfortunately", "I won't be able to attend", "Not attending", "I regret that I cannot come"])
      expect(att(t)).toBe("NO");
  });
  it("maybe / hedged replies", () => {
    for (const t of ["maybe, let me check", "Might be able to come", "Not sure yet", "Will let you know", "I'll try to make it", "50-50", "Depends on work"])
      expect(att(t)).toBe("MAYBE");
  });
  it("unclear or off-topic replies", () => {
    for (const t of ["What time does it start?", "Thanks!", "", "Yes and no", "Yes but I can't come"])
      expect(att(t)).toBe("UNCLEAR");
  });
  it("opt-out requests, even when phrased with a decline", () => {
    for (const t of ["STOP", "Please stop emailing me", "unsubscribe", "Don't contact me again", "no, remove me from this list", "Leave me alone"])
      expect(att(t)).toBe("OPT_OUT");
  });
  it("negations are not read as acceptance", () => {
    expect(att("not attending")).toBe("NO");
    expect(att("I am not coming")).toBe("NO");
  });
  it("extracts plus-ones", () => {
    const p = (t: string) => interpretReply(t).plus_ones;
    expect(p("Yes, will bring my wife")).toBe(1);
    expect(p("Yes, coming with my wife and son")).toBe(2);
    expect(p("Yes +1")).toBe(1);
    expect(p("Yes, plus one")).toBe(1);
    expect(p("Yes, plus 2")).toBe(2);
    expect(p("Yes, bringing three friends")).toBe(3);
    expect(p("Yes, party of 4")).toBe(3);
    expect(p("Yes, just me")).toBe(0);
    expect(p("Yes, coming alone")).toBe(0);
    expect(p("Yes")).toBeNull(); // unspecified stays null so the engine flags it
  });
  it("uncountable groups ('my kids') are UNCLEAR so seats are not guessed", () => {
    expect(att("Yes, bringing my kids")).toBe("UNCLEAR");
    expect(att("Yes, coming with the family")).toBe("UNCLEAR");
  });
  it("a hedged plus-one makes the whole reply need clarification", () => {
    expect(att("Yes I'll be there, might bring my wife")).toBe("MAYBE");
  });
  it("extracts dietary needs", () => {
    expect(interpretReply("Yes, I'm vegetarian").dietary).toEqual(["vegetarian"]);
    expect(interpretReply("Yes, coming. Gluten free and nut allergy").dietary).toEqual(["gluten-free", "nut-allergy"]);
    expect(interpretReply("Yes").dietary).toEqual([]);
  });
  it("keeps the original text", () => {
    expect(interpretReply("Yes!").raw_text).toBe("Yes!");
  });
});

describe("'no' used inside a non-answer is not a decline", () => {
  it("'no idea' / 'no clue' / 'dunno' are hedges, never a NO", () => {
    for (const t of ["no idea honestly", "No clue yet", "dunno", "I have no idea if I can come"]) expect(interpretReply(t).attendance).toBe("MAYBE");
  });
  it("real declines are unaffected", () => {
    for (const t of ["no", "No, thanks", "Sorry, can't make it"]) expect(interpretReply(t).attendance).toBe("NO");
  });
});
