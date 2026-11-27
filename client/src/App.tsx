import { Routes, Route, Navigate, useLocation, useParams } from "react-router-dom";
import { useAuth } from "./context/AuthContext";
import ProtectedRoute from "./components/ProtectedRoute";
import AppShell from "./components/AppShell";
import PdfPreviewHost from "./components/PdfPreviewHost";
import GettingStarted from "./components/GettingStarted";

import LoginPage from "./pages/LoginPage";
import DashboardPage from "./pages/DashboardPage";
import InventoryCategoriesPage from "./pages/InventoryCategoriesPage";
import AddProductPage from "./pages/AddProductPage";
import ManageProductsPage from "./pages/ManageProductsPage";
import StockRecountPage from "./pages/StockRecountPage";
import StockShrinkagePage from "./pages/StockShrinkagePage";
import AddCustomerPage from "./pages/AddCustomerPage";
import WaybillGeneratorPage from "./pages/WaybillGeneratorPage";
import SupplierProfilePage from "./pages/SupplierProfilePage";
import ViewCustomersPage from "./pages/ViewCustomersPage";
import CustomerProfilePage from "./pages/CustomerProfilePage";
import PosPage from "./pages/PosPage";
import BorrowedItemsPage from "./pages/BorrowedItemsPage";
import QuotationsPage from "./pages/QuotationsPage";
import SaleHistoryPage from "./pages/SaleHistoryPage";
import SaleDetailPage from "./pages/SaleDetailPage";
import ProductDetailPage from "./pages/ProductDetailPage";
import ReturnsPage from "./pages/ReturnsPage";
import SuppliersPage from "./pages/SuppliersPage";
import PurchasesPage from "./pages/PurchasesPage";
import PurchaseDetailPage from "./pages/PurchaseDetailPage";
import DeliveriesPage from "./pages/DeliveriesPage";
import CashBookPage from "./pages/CashBookPage";
import TransactionDetailPage from "./pages/TransactionDetailPage";
import ProfilePage from "./pages/ProfilePage";
import AttendancePage from "./pages/AttendancePage";
import StaffPage from "./pages/StaffPage";
import AddStaffPage from "./pages/AddStaffPage";
import ChequesPage from "./pages/ChequesPage";
import CouriersPage from "./pages/CourierReconciliationPage";
import CourierOrderHistoryPage from "./pages/CourierOrderHistoryPage";
import CourierPaymentRecordsPage from "./pages/CourierPaymentRecordsPage";
import GeneralSettingsPage from "./pages/GeneralSettingsPage";
import FindPage from "./pages/FindPage";
import AnalyticsPage from "./pages/AnalyticsPage";
import AuditLogPage from "./pages/AuditLogPage";
import { AdminApprovalProvider } from "./components/AdminApproval";
import { FeedbackProvider } from "./components/Feedback";
import PromotionsPage from "./pages/PromotionsPage";
import DeliveryPartnersPage from "./pages/DeliveryPartnersPage";

// Root path behaves differently per role: admin sees the Dashboard,
// staff is redirected straight to POS, matching the access model.
function RoleAwareHome() {
  const { user } = useAuth();
  if (user?.role === "staff") return <Navigate to="/pos" replace />;
  // a brand-new shop first sees what to set up (it hides itself once the shop has made a sale)
  return (
    <>
      <GettingStarted />
      <DashboardPage />
    </>
  );
}

// The orders / payment / points histories are tabs on the customer's page now; the old addresses lead there.
function ToCustomerTab({ tab }: { tab: string }) {
  const { id } = useParams();
  return <Navigate to={`/customers/${id}${tab === "orders" ? "" : `?tab=${tab}`}`} replace />;
}

// The supplier's payment history is a tab on their page now; the old address leads there.
function ToSupplierPayments() {
  const { id } = useParams();
  return <Navigate to={`/suppliers/${id}?tab=payments`} replace />;
}

// Paying suppliers is on the Suppliers page now (its Payments tab, and "Record payment"); the old address leads there.
function ToSuppliersPayments() {
  const location = useLocation();
  return <Navigate to="/suppliers?tab=payments" replace state={location.state} />;
}

export default function App() {
  return (
    <AdminApprovalProvider>
    <FeedbackProvider>
    <Routes>
      <Route path="/login" element={<LoginPage />} />

      <Route
        element={
          <ProtectedRoute>
            <AppShell />
          </ProtectedRoute>
        }
      >
        <Route path="/" element={<RoleAwareHome />} />
        <Route path="/pos" element={<PosPage />} />
        <Route path="/borrowed" element={<BorrowedItemsPage />} />
        <Route path="/inventory" element={<InventoryCategoriesPage />} />
        <Route path="/inventory/categories" element={<Navigate to="/inventory" replace />} />
        <Route
          path="/inventory/shrinkage"
          element={
            <ProtectedRoute adminOnly>
              <StockShrinkagePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/inventory/recount"
          element={
            <ProtectedRoute adminOnly>
              <StockRecountPage />
            </ProtectedRoute>
          }
        />

        <Route
          path="/products/add"
          element={
            <ProtectedRoute adminOnly>
              <AddProductPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/products"
          element={
            <ProtectedRoute adminOnly>
              <ManageProductsPage />
            </ProtectedRoute>
          }
        />
        <Route path="/products/:id" element={<ProductDetailPage />} />

        <Route path="/customers/add" element={<AddCustomerPage />} />
        <Route path="/customers/:id/orders" element={<ToCustomerTab tab="orders" />} />
        <Route path="/customers/:id/payment-history" element={<ToCustomerTab tab="payments" />} />
        <Route path="/customers/:id/loyalty-history" element={<ToCustomerTab tab="points" />} />
        <Route path="/customers/:id" element={<CustomerProfilePage />} />
        <Route path="/customers" element={<ViewCustomersPage />} />
        <Route
          path="/staff"
          element={
            <ProtectedRoute adminOnly>
              <StaffPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/staff/add"
          element={
            <ProtectedRoute adminOnly>
              <AddStaffPage />
            </ProtectedRoute>
          }
        />

        <Route path="/sales" element={<SaleHistoryPage />} />
        <Route path="/sales/:id" element={<SaleDetailPage />} />
        <Route path="/quotations" element={<QuotationsPage />} />
        <Route path="/returns" element={<ReturnsPage />} />

        <Route
          path="/suppliers"
          element={
            <ProtectedRoute adminOnly>
              <SuppliersPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/suppliers/:id/payment-history"
          element={
            <ProtectedRoute adminOnly>
              <ToSupplierPayments />
            </ProtectedRoute>
          }
        />
        <Route
          path="/suppliers/:id"
          element={
            <ProtectedRoute adminOnly>
              <SupplierProfilePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/purchases"
          element={
            <ProtectedRoute adminOnly>
              <PurchasesPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/purchases/:id"
          element={
            <ProtectedRoute adminOnly>
              <PurchaseDetailPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/supplier-payments"
          element={
            <ProtectedRoute adminOnly>
              <ToSuppliersPayments />
            </ProtectedRoute>
          }
        />
        <Route
          path="/cheques"
          element={
            <ProtectedRoute adminOnly>
              <ChequesPage />
            </ProtectedRoute>
          }
        />
        <Route path="/deliveries" element={<DeliveriesPage />} />
        <Route path="/waybill-generator" element={<WaybillGeneratorPage />} />
        <Route
          path="/couriers"
          element={
            <ProtectedRoute adminOnly>
              <CouriersPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/couriers/history"
          element={
            <ProtectedRoute adminOnly>
              <CourierOrderHistoryPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/couriers/payments"
          element={
            <ProtectedRoute adminOnly>
              <CourierPaymentRecordsPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/cash-book"
          element={
            <ProtectedRoute adminOnly>
              <CashBookPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/cash-book/:code"
          element={
            <ProtectedRoute adminOnly>
              <TransactionDetailPage />
            </ProtectedRoute>
          }
        />

        <Route path="/profile" element={<ProfilePage />} />
        <Route
          path="/attendance"
          element={
            <ProtectedRoute adminOnly>
              <AttendancePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/settings/general"
          element={
            <ProtectedRoute adminOnly>
              <GeneralSettingsPage />
            </ProtectedRoute>
          }
        />
        <Route path="/find" element={<FindPage />} />
        <Route
          path="/analytics"
          element={
            <ProtectedRoute adminOnly>
              <AnalyticsPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/audit-log"
          element={
            <ProtectedRoute adminOnly>
              <AuditLogPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/delivery-partners"
          element={
            <ProtectedRoute adminOnly>
              <DeliveryPartnersPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/promotions"
          element={
            <ProtectedRoute adminOnly>
              <PromotionsPage />
            </ProtectedRoute>
          }
        />
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    <PdfPreviewHost />
    </FeedbackProvider>
    </AdminApprovalProvider>
  );
}
