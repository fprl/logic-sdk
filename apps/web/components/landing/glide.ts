// One highlight per group that glides between items (Fluid Functionalism's fluid hover and tabs, by hand):
// a [data-glide] container holds [data-glide-item]s and two pills. The selected pill sits on the item whose
// aria-selected or aria-pressed is true and moves when that changes. The hover pill fades in where the pointer lands,
// glides between unselected items, never crosses the selected one, and fades out where it is.

/** Put a pill over an item, by transform. Without `animate`, it jumps there. */
export function place(pill: HTMLElement, item: HTMLElement, animate = true) {
  if (!animate) pill.style.transition = "none";

  pill.style.width = `${item.offsetWidth}px`;
  pill.style.height = `${item.offsetHeight}px`;
  pill.style.transform = `translate(${item.offsetLeft}px, ${item.offsetTop}px)`;
  if (!animate) {
    void pill.offsetWidth;
    pill.style.transition = "";
  }
}

const isSelected = (item: HTMLElement) =>
  item.getAttribute("aria-selected") === "true" || item.getAttribute("aria-pressed") === "true";

export function setUpGlide(root: ParentNode = document) {
  for (const group of root.querySelectorAll<HTMLElement>("[data-glide]")) {
    const items = [...group.querySelectorAll<HTMLElement>("[data-glide-item]")];
    const selected = group.querySelector<HTMLElement>('[data-pill="selected"]')!;
    const hover = group.querySelector<HTMLElement>('[data-pill="hover"]')!;
    let hovered: HTMLElement | undefined;

    const sync = (animate: boolean) => {
      const current = items.find(isSelected);
      if (current) place(selected, current, animate);
      if (hovered && isSelected(hovered)) hover.removeAttribute("data-shown");
    };

    for (const item of items) {
      item.addEventListener("pointerenter", () => {
        if (isSelected(item)) {
          hover.removeAttribute("data-shown");
          hovered = item;
          return;
        }

        // a fresh entry, or one that would cross the selected item, fades in where it lands instead of sliding
        const from = hovered ? items.indexOf(hovered) : -1;
        const to = items.indexOf(item);
        const pick = items.findIndex(isSelected);
        const crosses =
          from === -1 || !hover.hasAttribute("data-shown") || (pick > Math.min(from, to) && pick < Math.max(from, to));

        place(hover, item, !crosses);
        hover.setAttribute("data-shown", "");
        hovered = item;
      });
    }

    group.addEventListener("pointerleave", () => {
      hover.removeAttribute("data-shown");
      hovered = undefined;
    });

    new MutationObserver(() => sync(true)).observe(group, {
      attributeFilter: ["aria-selected", "aria-pressed"],
      subtree: true,
    });

    new ResizeObserver(() => sync(false)).observe(group);
    sync(false);
  }
}
