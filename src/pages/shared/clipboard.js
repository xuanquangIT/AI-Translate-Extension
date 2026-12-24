/** Invoke from the click handler. Select output for manual copy if both APIs fail. */
export async function copyOutput(output) {
  try {
    await navigator.clipboard.writeText(output.textContent);
    return true;
  } catch {
    const selection = window.getSelection();
    if (!selection) return false;
    const previous = Array.from({ length: selection.rangeCount }, (_, index) =>
      selection.getRangeAt(index).cloneRange()
    );
    const range = document.createRange();
    range.selectNodeContents(output);
    selection.removeAllRanges();
    selection.addRange(range);
    try {
      if (!document.execCommand('copy')) return false;
      selection.removeAllRanges();
      for (const original of previous) selection.addRange(original);
      return true;
    } catch {
      return false;
    }
  }
}
