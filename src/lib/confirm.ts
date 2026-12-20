// In-app confirmation dialogs (styled with the app theme instead of the
// native OS message box). `confirmDialog` resolves with the chosen button id.
import { create } from "zustand";

export interface ConfirmButton {
  id: string;
  label: string;
  /** "primary" = recommended action, "danger" = destructive. */
  tone?: "primary" | "danger" | "plain";
}

export interface ConfirmRequest {
  title: string;
  message: string;
  detail?: string;
  icon?: "warning" | "info";
  buttons: ConfirmButton[];
  /** Button id returned by Escape / the close button / clicking outside. */
  cancelId: string;
}

interface ConfirmState {
  current: (ConfirmRequest & { resolve: (id: string) => void }) | null;
}

export const useConfirm = create<ConfirmState>(() => ({ current: null }));

export function confirmDialog(req: ConfirmRequest): Promise<string> {
  return new Promise((resolve) => {
    // A newer request replaces an open one; the old one counts as cancelled.
    useConfirm.getState().current?.resolve(useConfirm.getState().current!.cancelId);
    useConfirm.setState({
      current: {
        ...req,
        resolve: (id) => {
          useConfirm.setState({ current: null });
          resolve(id);
        },
      },
    });
  });
}

/** Yes / no question → true for yes. */
export async function askYesNo(title: string, message: string, yes: string, no: string, danger = false): Promise<boolean> {
  const id = await confirmDialog({
    title,
    message,
    icon: "warning",
    buttons: [
      { id: "no", label: no },
      { id: "yes", label: yes, tone: danger ? "danger" : "primary" },
    ],
    cancelId: "no",
  });
  return id === "yes";
}
