import { ReactNode, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Boxes, SquarePen } from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { openProductInInventory } from "../lib/productView";
import ProductViewTabs, { PRODUCT_VIEWS, type ProductView } from "./ProductViewTabs";
import ProductDetailsModal from "./ProductDetailsModal";
import ProductAnalyticsModal from "./ProductAnalyticsModal";
import ProductSalesModal from "./ProductSalesModal";
import ProductDownloadModal from "./ProductDownloadModal";

// Everything a product's "⋮" menu opens, in one place. The Stock list, the Manage list and the product page all use this, so the menu
// is the same on every page and a change is made once:
//
//   const views = useProductViews();
//   <ActionMenu items={views.menuItems({ id, title })} />   // one per row
//   {views.modal}                                           // once per page
//
// Admin gets Details, Analytics, Sold invoices, Download report, then Restock and Edit details; a cashier gets Download report only.
// Restock and Edit details go to the product's panel on the Manage list unless the page passes its own (the Manage list opens them in place).
export function useProductViews() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const isAdmin = user?.role === "admin";
  const [shown, setShown] = useState<{ view: ProductView; id: number; title: string } | null>(null);

  const show = (view: ProductView, id: number, title: string) => setShown({ view, id, title });

  function menuItems(product: { id: number; title: string }, manage?: { restock: () => void; edit: () => void }) {
    const views = PRODUCT_VIEWS.filter((v) => isAdmin || v.view === "report").map(({ view, label, icon: Icon }) => ({
      label,
      icon: <Icon size={14} />,
      onClick: () => show(view, product.id, product.title),
    }));
    if (!isAdmin) return views;
    return [
      ...views,
      { label: "Restock", icon: <Boxes size={14} />, group: "Manage", onClick: manage?.restock ?? (() => openProductInInventory(navigate, product.id, "restock")) },
      { label: "Edit details", icon: <SquarePen size={14} />, group: "Manage", onClick: manage?.edit ?? (() => openProductInInventory(navigate, product.id, "details")) },
    ];
  }

  // Only an admin has more than one view (the rest are admin-only), so a cashier gets no strip.
  const tabs = (view: ProductView, id: number, title: string): ReactNode =>
    isAdmin ? <ProductViewTabs current={view} onSelect={(v) => show(v, id, title)} /> : undefined;

  let modal: ReactNode = null;
  if (shown) {
    const { view, id, title } = shown;
    const close = () => setShown(null);
    const common = { productId: id, onClose: close, tabs: tabs(view, id, title) };
    if (view === "details") modal = <ProductDetailsModal {...common} productTitle={title} onEdit={() => openProductInInventory(navigate, id, "details")} />;
    else if (view === "analytics") modal = <ProductAnalyticsModal {...common} productTitle={title} />;
    else if (view === "sales") modal = <ProductSalesModal {...common} productTitle={title} />;
    else modal = <ProductDownloadModal {...common} title={title} />;
  }

  return { menuItems, modal, isAdmin };
}
