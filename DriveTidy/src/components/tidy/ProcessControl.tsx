import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { CircleStop, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";

type ActiveProcess = { id: number; label: string; stop: () => void };
type ProcessControlValue = { registerProcess: (label: string, stop: () => void) => () => void };

const ProcessControlContext = createContext<ProcessControlValue | null>(null);

export function ProcessControlProvider({ children }: { children: ReactNode }) {
  const [processes, setProcesses] = useState<ActiveProcess[]>([]);
  const [stopping, setStopping] = useState(false);
  const nextId = useRef(0);

  useEffect(() => {
    if (processes.length === 0) setStopping(false);
  }, [processes.length]);

  const registerProcess = useCallback((label: string, stop: () => void) => {
    const id = ++nextId.current;
    setStopping(false);
    setProcesses((current) => [...current, { id, label, stop }]);
    return () => {
      setProcesses((current) => current.filter((process) => process.id !== id));
    };
  }, []);

  const stopAll = () => {
    if (stopping || processes.length === 0) return;
    setStopping(true);
    for (const process of [...processes].reverse()) {
      try {
        process.stop();
      } catch {
        // A process may finish between the dock render and this click.
      }
    }
  };

  return (
    <ProcessControlContext.Provider value={{ registerProcess }}>
      {children}
      {processes.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-[60] px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <div className="mx-auto flex max-w-4xl items-center gap-3 rounded-2xl border border-primary/20 bg-card/95 px-4 py-3 shadow-[0_16px_60px_-18px_oklch(0.2_0.04_160_/_0.35)] backdrop-blur-xl sm:px-5">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
              {stopping ? (
                <CircleStop className="h-4 w-4" />
              ) : (
                <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-card-foreground">
                {stopping
                  ? "Stopping safely…"
                  : processes.length === 1
                    ? processes[0]!.label
                    : `${processes.length} tasks running`}
              </p>
              {processes.length > 1 && !stopping && (
                <p className="truncate text-xs text-muted-foreground">
                  {processes.map((process) => process.label).join(" · ")}
                </p>
              )}
              {stopping && (
                <p className="text-xs text-muted-foreground">
                  Finishing the current safe step before stopping.
                </p>
              )}
            </div>
            <Button variant="destructive" size="sm" onClick={stopAll} disabled={stopping}>
              <CircleStop className="h-4 w-4" />
              {stopping ? "Stopping" : "Stop"}
            </Button>
          </div>
        </div>
      )}
    </ProcessControlContext.Provider>
  );
}

export function useProcessControl() {
  const context = useContext(ProcessControlContext);
  if (!context) throw new Error("Process controls must be inside ProcessControlProvider.");
  return context;
}
