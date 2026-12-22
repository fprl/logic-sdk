import { defineComponents } from "blume";

import Arrow from "./components/diagram/Arrow.astro";
import Check from "./components/diagram/Check.astro";
import Diagram from "./components/diagram/Diagram.astro";
import Fan from "./components/diagram/Fan.astro";
import Flow from "./components/diagram/Flow.astro";
import Group from "./components/diagram/Group.astro";
import Node from "./components/diagram/Node.astro";
import Stack from "./components/diagram/Stack.astro";

export default defineComponents({
  mdx: { Diagram, Node, Check, Flow, Arrow, Fan, Group, Stack },
});
