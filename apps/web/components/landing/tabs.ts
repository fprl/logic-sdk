// Tabs for the homepage: in a [data-tabs] group, pressing a [data-tab] shows the [data-panel] with the same index.
export function setUpTabs(root: ParentNode = document) {
  for (const group of root.querySelectorAll<HTMLElement>("[data-tabs]")) {
    const tabs = [...group.querySelectorAll<HTMLButtonElement>("[data-tab]")];
    const panels = [...group.querySelectorAll<HTMLElement>("[data-panel]")];
    for (const tab of tabs) {
      tab.addEventListener("click", () => {
        for (const t of tabs) t.setAttribute("aria-selected", String(t === tab));
        for (const panel of panels) panel.hidden = panel.dataset.panel !== tab.dataset.tab;
      });
    }
  }
}
