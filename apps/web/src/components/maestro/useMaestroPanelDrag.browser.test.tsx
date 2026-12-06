import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { isMaestroHeaderDragTarget, type MaestroPillPosition } from "./maestro.logic";
import { useMaestroPanelDrag } from "./useMaestroPanelDrag";

const VIEWPORT = { width: 1000, height: 800 };
const SIZE = { width: 400, height: 400 };
const POINTER = { bubbles: true, pointerId: 1, button: 0 };

function DragHarness({
  enabled,
  onMove,
}: {
  readonly enabled: boolean;
  readonly onMove: (position: MaestroPillPosition) => void;
}) {
  const { handlers } = useMaestroPanelDrag({
    enabled,
    viewport: VIEWPORT,
    size: SIZE,
    onMove,
  });
  return (
    <div
      data-maestro-panel=""
      style={{
        position: "fixed",
        left: 100,
        top: 100,
        width: SIZE.width,
        height: SIZE.height,
      }}
    >
      <div data-testid="header" {...handlers}>
        <span data-testid="title">Maestro</span>
        <button type="button" data-testid="control">
          Control
        </button>
      </div>
    </div>
  );
}

function dispatchPointer(
  target: Element,
  type: string,
  x: number,
  y: number,
  buttons = type === "pointermove" ? 1 : 0,
) {
  target.dispatchEvent(
    new PointerEvent(type, {
      ...POINTER,
      clientX: x,
      clientY: y,
      buttons,
    }),
  );
}

describe("useMaestroPanelDrag", () => {
  it("moves and clamps the panel when the header is dragged", async () => {
    const onMove = vi.fn();
    await using screen = await render(<DragHarness enabled onMove={onMove} />);
    const header = screen.getByTestId("header").element();
    const title = screen.getByTestId("title").element();
    using _capture = vi.spyOn(header, "setPointerCapture").mockImplementation(() => {});

    await act(() => {
      dispatchPointer(title, "pointerdown", 120, 120);
      dispatchPointer(header, "pointermove", 170, 160);
      dispatchPointer(header, "pointerup", 170, 160);
    });
    expect(onMove).toHaveBeenLastCalledWith({ x: 150, y: 140 });

    await act(() => {
      dispatchPointer(title, "pointerdown", 120, 120);
      dispatchPointer(header, "pointermove", 5000, 5000);
      dispatchPointer(header, "pointerup", 5000, 5000);
    });
    expect(onMove).toHaveBeenLastCalledWith({
      x: VIEWPORT.width - 8 - SIZE.width,
      y: VIEWPORT.height - 8 - SIZE.height,
    });
  });

  it("leaves presses on header controls alone", async () => {
    const onMove = vi.fn();
    await using screen = await render(<DragHarness enabled onMove={onMove} />);
    const header = screen.getByTestId("header").element();
    const control = screen.getByTestId("control").element();
    using _capture = vi.spyOn(header, "setPointerCapture").mockImplementation(() => {});

    await act(() => {
      dispatchPointer(control, "pointerdown", 120, 120);
      dispatchPointer(header, "pointermove", 220, 220);
      dispatchPointer(header, "pointerup", 220, 220);
    });

    expect(onMove).not.toHaveBeenCalled();
  });

  it("treats a move under the threshold as a press, not a drag", async () => {
    const onMove = vi.fn();
    await using screen = await render(<DragHarness enabled onMove={onMove} />);
    const header = screen.getByTestId("header").element();
    const title = screen.getByTestId("title").element();

    await act(() => {
      dispatchPointer(title, "pointerdown", 120, 120);
      dispatchPointer(header, "pointermove", 122, 122);
      dispatchPointer(header, "pointerup", 122, 122);
    });

    expect(onMove).not.toHaveBeenCalled();
  });

  it("forgets a press released away from the header instead of resuming on hover", async () => {
    const onMove = vi.fn();
    await using screen = await render(<DragHarness enabled onMove={onMove} />);
    const header = screen.getByTestId("header").element();
    const title = screen.getByTestId("title").element();
    using _capture = vi.spyOn(header, "setPointerCapture").mockImplementation(() => {});

    await act(() => {
      dispatchPointer(title, "pointerdown", 120, 120);
      dispatchPointer(header, "pointermove", 220, 220, 0);
      dispatchPointer(header, "pointermove", 260, 260);
      dispatchPointer(header, "pointerup", 260, 260);
    });

    expect(onMove).not.toHaveBeenCalled();
  });

  it("never drags when disabled", async () => {
    const onMove = vi.fn();
    await using screen = await render(<DragHarness enabled={false} onMove={onMove} />);
    const header = screen.getByTestId("header").element();
    const title = screen.getByTestId("title").element();

    await act(() => {
      dispatchPointer(title, "pointerdown", 120, 120);
      dispatchPointer(header, "pointermove", 220, 220);
      dispatchPointer(header, "pointerup", 220, 220);
    });

    expect(onMove).not.toHaveBeenCalled();
  });
});

describe("isMaestroHeaderDragTarget", () => {
  const createHeader = () => {
    const element = document.createElement("div");
    element.setAttribute("data-maestro-header", "");
    document.body.append(element);
    return element;
  };

  it("starts a drag from plain header content", () => {
    const element = createHeader();
    const span = document.createElement("span");
    span.textContent = "Maestro";
    element.append(span);
    try {
      expect(isMaestroHeaderDragTarget(span, element)).toBe(true);
      expect(isMaestroHeaderDragTarget(span.firstChild, element)).toBe(true);
      expect(isMaestroHeaderDragTarget(element, element)).toBe(true);
    } finally {
      element.remove();
    }
  });

  it("leaves controls inside the header alone", () => {
    const element = createHeader();
    const button = document.createElement("button");
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    button.append(icon);
    const menuItem = document.createElement("div");
    menuItem.setAttribute("role", "menuitem");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    element.append(button, menuItem, editable);
    try {
      expect(isMaestroHeaderDragTarget(button, element)).toBe(false);
      expect(isMaestroHeaderDragTarget(icon, element)).toBe(false);
      expect(isMaestroHeaderDragTarget(menuItem, element)).toBe(false);
      expect(isMaestroHeaderDragTarget(editable, element)).toBe(false);
    } finally {
      element.remove();
    }
  });

  it("ignores targets outside the header", () => {
    const element = createHeader();
    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      expect(isMaestroHeaderDragTarget(outside, element)).toBe(false);
      expect(isMaestroHeaderDragTarget(null, element)).toBe(false);
    } finally {
      outside.remove();
      element.remove();
    }
  });
});
