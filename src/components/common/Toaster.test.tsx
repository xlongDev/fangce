import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it } from "vitest";

import { Toaster } from "@/components/common/Toaster";
import { useToasts } from "@/stores/toasts";

/** The toast's icon colour is the one visible half of a result that started on
 *  a book card. Pin it: the store carrying `emphasis` is useless if the view
 *  ignores it. */
function renderToaster() {
  return render(
    <MemoryRouter>
      <Toaster />
    </MemoryRouter>,
  );
}

const icon = () => screen.getByRole("status").querySelector("svg");

describe("Toaster", () => {
  beforeEach(() => useToasts.setState({ toasts: [] }));

  it("keeps the ordinary success green without an emphasis", () => {
    useToasts.getState().push({ tone: "success", message: "已保存" });
    renderToaster();
    expect(icon()?.getAttribute("class")).toContain("text-success");
  });

  it("borrows the card's accent when the message asks for it", () => {
    useToasts.getState().push({
      tone: "success",
      message: "《书》已提交到 Kindle",
      emphasis: "accent",
    });
    renderToaster();
    expect(icon()?.getAttribute("class")).toContain("text-accent");
  });

  it("sizes each toast to its own message instead of reserving a fixed width", () => {
    useToasts.getState().push({ tone: "success", message: "已保存" });
    renderToaster();
    // A fixed `w-[…]` on the stack reserves the long-message width for every
    // short toast; `items-end` keeps each row shrink-to-fit when several stack.
    const stack = screen.getByRole("status").parentElement;
    expect(stack?.className).toContain("max-w-[");
    expect(stack?.className).toContain("items-end");
    expect(stack?.className).not.toMatch(/(?:^|\s)w-\[/);
  });

  it("keeps an overlong error message inside the toast stack", () => {
    useToasts.getState().push({
      tone: "error",
      message: `连不上 NeoDB：error sending request for url (https://neodb.social/api/catalog/search?query=${"%E8%A7%A3".repeat(40)})`,
    });
    renderToaster();
    const toast = screen.getByRole("alert");
    expect(toast.className).toContain("max-w-full");
    expect(toast.querySelector("p")?.className).toContain("wrap-anywhere");
  });
});
