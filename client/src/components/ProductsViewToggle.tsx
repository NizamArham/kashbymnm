import { useNavigate } from "react-router-dom";
import { TabToggle } from "./ui";

// Stock and Manage are two views of the same products — counting what's on the shelf, or editing what's sold — so an
// admin switches between them right at the top of either page instead of through two menu entries. (Staff only
// ever see the Stock view, where this isn't shown.)
export default function ProductsViewToggle({ current }: { current: "stock" | "manage" | "recount" | "shrinkage" }) {
  const navigate = useNavigate();
  return (
    <TabToggle
      value={current}
      onChange={(v) => navigate(v === "stock" ? "/inventory" : v === "manage" ? "/products" : v === "recount" ? "/inventory/recount" : "/inventory/shrinkage")}
      options={[
        { value: "stock", label: "Stock" },
        { value: "manage", label: "Manage" },
        { value: "recount", label: "Weekly recount" },
        { value: "shrinkage", label: "Shrinkage" },
      ]}
    />
  );
}
