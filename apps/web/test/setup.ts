import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// jsdom has no layout engine.
Element.prototype.scrollIntoView ??= function () {};

afterEach(() => cleanup());
