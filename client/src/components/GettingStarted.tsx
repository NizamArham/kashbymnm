import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Check, ChevronRight, X } from "lucide-react";
import { api } from "../lib/api";
import { Card } from "./ui";

// A new shop's first screen: a short checklist of what to set up, each step one click from where it's done. It shows only for an admin, only
// while no sale has been made yet (a shop that is already trading never sees it), and until it's hidden.

interface Item {
  key: string;
  label: string;
  hint: string;
  done: boolean;
  to: string;
}

export default function GettingStarted() {
  const navigate = useNavigate();
  const [state, setState] = useState<{ visible: boolean; items: Item[] } | null>(null);

  useEffect(() => {
    api
      .get<{ visible: boolean; items: Item[] }>("/app-settings/getting-started")
      .then(setState)
      .catch(() => setState(null));
  }, []);

  if (!state?.visible) return null;
  const doneCount = state.items.filter((i) => i.done).length;

  async function hide() {
    setState(null);
    api.post("/app-settings/getting-started/hide", {}).catch(() => {});
  }

  return (
    <Card className="mb-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-gray-900">Let's get your shop ready</h2>
          <p className="mt-0.5 text-xs text-gray-500">
            {doneCount} of {state.items.length} done. Each step takes a minute or two — and you can come back to any of them later.
          </p>
        </div>
        <button onClick={hide} className="flex-shrink-0 rounded-lg p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600" title="Hide this" aria-label="Hide this">
          <X size={16} />
        </button>
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-gray-100">
        <div className="h-full rounded-full bg-gray-900 transition-all" style={{ width: `${(doneCount / state.items.length) * 100}%` }} />
      </div>
      <ul className="mt-3 divide-y divide-gray-100">
        {state.items.map((item) => (
          <li key={item.key}>
            <button onClick={() => navigate(item.to)} className="flex w-full items-center gap-3 py-2.5 text-left hover:bg-gray-50">
              <span className={`flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full border ${item.done ? "border-gray-900 bg-gray-900 text-white" : "border-gray-300"}`}>
                {item.done && <Check size={12} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className={`block text-sm ${item.done ? "text-gray-400 line-through" : "font-medium text-gray-900"}`}>{item.label}</span>
                {!item.done && <span className="block text-xs text-gray-500">{item.hint}</span>}
              </span>
              <ChevronRight size={14} className="flex-shrink-0 text-gray-300" />
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}
