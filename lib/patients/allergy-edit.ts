/** Allergy names typed as a comma-separated list. */
export function parseAllergyText(text: string | undefined | null): string[] {
  const seen = new Set<string>();
  return (text ?? "").split(",").map((part) => part.trim()).filter((part) => {
    const key = allergyKey(part);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function allergyKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * What the user changed, relative to the records the form was opened with. Only names the user
 * actually deleted are removed, so an allergy added by someone else in the meantime survives.
 * A stored name may itself contain commas ("Penicillin, severe"): it is kept while all of its
 * parts are still in the text.
 */
export function diffAllergies(original: string[], text: string | undefined | null): { added: string[]; removed: string[] } {
  const typed = parseAllergyText(text);
  const typedKeys = new Set(typed.map(allergyKey));
  const covered = new Set<string>();
  const removed: string[] = [];
  for (const name of original) {
    const parts = parseAllergyText(name).map(allergyKey);
    if (parts.every((part) => typedKeys.has(part))) parts.forEach((part) => covered.add(part));
    else removed.push(name);
  }
  return { added: typed.filter((name) => !covered.has(allergyKey(name))), removed };
}
