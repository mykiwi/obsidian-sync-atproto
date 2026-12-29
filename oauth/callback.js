/**
 * Hand the parameters of the address over to Obsidian.
 *
 * It sends nothing: the parameters stay in the browser.
 */
function handOver() {
  // These two must stay those of src/core/auth/config.ts. A test compares them.
  const action = "atproto-oauth";
  const names = ["state", "iss", "code", "error", "error_description"];

  /**
   * Find an element that the page always holds, whatever its kind.
   *
   * @type {(id: string) => any}
   */
  const find = (id) => document.getElementById(id);
  const given = new URLSearchParams(
    `${location.search.slice(1)}&${location.hash.slice(1)}`,
  );
  const kept = new URLSearchParams();
  for (const name of names) {
    const value = given.get(name);
    if (value !== null) {
      kept.set(name, value);
    }
  }
  if (!kept.has("state")) {
    find("message").textContent =
      "Nothing to finish here. Start the sign-in from Obsidian.";
    return;
  }
  find("message").textContent = kept.has("error")
    ? "The sign-in did not succeed. Go back to Obsidian to see why."
    : "Almost done. Go back to Obsidian to finish the sign-in.";
  // Not every reader of such a link turns a plus sign into a space.
  const link = `obsidian://${action}?${kept.toString().replace(/\+/g, "%20")}`;
  find("open").href = link;
  find("link").value = link;
  find("actions").hidden = false;
  find("copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(link);
      find("copied").textContent = "Copied. Paste it in Obsidian.";
    } catch {
      find("link").select();
      find("copied").textContent = "Copy the selected text by hand.";
    }
  });
}

handOver();
