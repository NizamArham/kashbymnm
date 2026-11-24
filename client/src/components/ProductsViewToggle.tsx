import { useNavigate } from "react-router-dom";
import { ClipboardCheck, PackageMinus } from "lucide-react";
import { ActionMenu, TabToggle } from "./ui";

type View = "stock" | "manage" | "recount" | "shrinkage";

const PATH: Record<View, string> = {
  stock: "/inventory",
  manage: "/products",
  recount: "/inventory/recount",
  shrinkage: "/inventory/shrinkage",
};

// Rarely-used pages that live with the products but don't need a tab of their own: they sit behind the "⋮" beside the tabs.
const MORE: { view: "recount" | "shrinkage"; label: string }[] = [
  { view: "recount", label: "Weekly recount" },
  { view: "shrinkage", label: "Shrinkage" },
];

// Stock and Manage are two views of the same products — counting what's on the shelf, or editing what's sold — so an
// admin switches between them right at the top of either page instead of through two menu entries. The weekly recount
// and the shrinkage report are tucked behind the "⋮"; while one of them is open its name shows as a third tab, so it's
// clear where you are. (Staff only ever see the Stock view, where this isn't shown.)
export default function ProductsViewToggle({ current }: { current: View }) {
  const navigate = useNavigate();
  const onMorePage = current === "recount" || current === "shrinkage";
  return (
    <div className="flex items-center gap-1">
      <TabToggle
        value={current}
        onChange={(v) => navigate(PATH[v])}
        options={[
          { value: "stock", label: "Stock" },
          { value: "manage", label: "Manage" },
          ...(onMorePage ? [{ value: current, label: MORE.find((m) => m.view === current)!.label }] : []),
        ]}
      />
      <ActionMenu
        items={MORE.map((m) => ({
          label: m.label,
          icon: m.view === "recount" ? <ClipboardCheck size={14} /> : <PackageMinus size={14} />,
          onClick: () => navigate(PATH[m.view]),
        }))}
      />
    </div>
  );
}
