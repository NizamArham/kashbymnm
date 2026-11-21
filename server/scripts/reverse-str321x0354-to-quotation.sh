#!/bin/bash
# STR321X0354 (12 x TH-Oxford Cotton Shirt-OG, Rs. 68,400 by bank transfer) was rung up as a walk-in in-store sale, but it is an order for
# a customer in Pakistan. This puts it back as a PAYMENT REQUEST (QUO321X0354) so it can be opened in POS and made again as an online
# order for the right customer:
#   - the invoice becomes QUO321X0354 — the same number the app turns back into an invoice when a payment request is made into a sale
#   - it is a payment request open until the end of today, an online order, with nothing paid on it
#   - the 12 pieces go from sold back to available, held for it until the end of today (nobody else can sell them)
#   - the Rs. 68,400 income line in the cash book is removed; you record the payment again when you make the sale
# Only done while: it is a completed sale, not voided, a walk-in, no delivery, no returns, no store credit or points, and its cash book
# income is exactly the one Rs. 68,400 bank-transfer line.
#
#   ./reverse-str321x0354-to-quotation.sh          show it, ask, back up the database, then change it
# Optional: a different database file as the last argument (used for testing on a copy). YES=1 skips the question.
#
# To go back afterwards: restore the backup this script prints (stop the server first).

SQL=/usr/bin/sqlite3
LIVE="/Users/nizamarham/Documents/M&M/kashbymnm/server/data/mm-clothing.db"
INVOICE="STR321X0354"
DB="${1:-$LIVE}"
[ -f "$DB" ] || { echo "Database not found: $DB"; exit 1; }

SALE=$($SQL "$DB" "SELECT id FROM sales WHERE invoice = '$INVOICE';")
[ -n "$SALE" ] || { echo "Sale $INVOICE not found (it may already have been changed). Nothing changed."; exit 1; }
QUO="QUO${INVOICE:3}"

echo "Sale now:"
$SQL -header -column "$DB" "SELECT invoice, status, sale_type, customer_id, total, amount_paid, payment_status, payment_method, is_voided FROM sales WHERE id = $SALE;"
echo; echo "Its pieces:"
$SQL -header -column "$DB" "SELECT COUNT(*) AS pieces, p.product_title, GROUP_CONCAT(DISTINCT i.status) AS stock_status FROM sale_items si JOIN inventory i ON i.id = si.inventory_id JOIN products p ON p.id = i.product_id WHERE si.sale_id = $SALE GROUP BY p.product_title;"
echo; echo "Its cash book lines:"
$SQL -header -column "$DB" "SELECT transaction_code, type, category, payment_method, amount, entry_date FROM cash_book WHERE reference_id = $SALE AND category = 'sale';"

OK=$($SQL "$DB" "
SELECT
  (SELECT COUNT(*) FROM sales WHERE id = $SALE AND status = 'completed' AND is_voided = 0 AND customer_id IS NULL AND sale_type = 'in_store')
  * (SELECT COUNT(*) = 0 FROM sales WHERE invoice = '$QUO')
  * (SELECT COUNT(*) = 0 FROM deliveries WHERE sale_id = $SALE)
  * (SELECT COUNT(*) = 0 FROM return_requests WHERE sale_item_id IN (SELECT id FROM sale_items WHERE sale_id = $SALE))
  * (SELECT COUNT(*) = 0 FROM returns WHERE sale_item_id IN (SELECT id FROM sale_items WHERE sale_id = $SALE))
  * (SELECT COUNT(*) = 0 FROM store_credit_transactions WHERE reference_id = $SALE)
  * (SELECT COUNT(*) = 0 FROM loyalty_transactions WHERE reference_id = $SALE)
  * (SELECT COUNT(*) = 0 FROM sale_items si JOIN inventory i ON i.id = si.inventory_id WHERE si.sale_id = $SALE AND i.status <> 'sold')
  * (SELECT COUNT(*) = 1 FROM cash_book WHERE reference_id = $SALE AND category = 'sale' AND type = 'income' AND amount = 68400 AND payment_method = 'bank_transfer')
  * (SELECT COUNT(*) = 12 FROM sale_items WHERE sale_id = $SALE);")
if [ "$OK" != "1" ]; then
  echo
  echo "Stopping: $INVOICE isn't in the state this script expects (a completed walk-in sale of 12 pieces, Rs. 68,400 by bank transfer, no"
  echo "delivery, returns, credit or points, and $QUO not already used). Nothing changed."
  exit 1
fi

echo
echo "Will turn $INVOICE into payment request $QUO (open until the end of today), hold its 12 pieces, and remove its Rs. 68,400 cash book line."
if [ "$YES" != "1" ]; then
  read -r -p "Type yes to back up and change it: " ANSWER
  [ "$ANSWER" = "yes" ] || { echo "Cancelled. Nothing changed."; exit 0; }
fi
BACKUP="$DB.bak-preStr321Quotation-$(/bin/date +%Y%m%d%H%M%S)"
$SQL "$DB" ".backup '$BACKUP'" || { echo "Backup failed. Nothing changed."; exit 1; }
echo "Backup saved: $BACKUP"

$SQL "$DB" <<SQLEOF
BEGIN;
UPDATE sales
   SET invoice = '$QUO',
       status = 'quotation',
       sale_type = 'online',
       quotation_valid_until = strftime('%Y-%m-%d', datetime('now', '+330 minutes')) || ' 23:59:59',
       amount_paid = 0,
       payment_status = 'unpaid',
       payment_method = NULL,
       amount_received = NULL,
       change_due = 0,
       overpaid_amount = 0
 WHERE id = $SALE;
UPDATE inventory
   SET status = 'available',
       held_for_sale_id = $SALE,
       held_until = strftime('%Y-%m-%d', datetime('now', '+330 minutes')) || ' 23:59:59'
 WHERE id IN (SELECT inventory_id FROM sale_items WHERE sale_id = $SALE);
DELETE FROM cash_book WHERE reference_id = $SALE AND category = 'sale' AND type = 'income';
INSERT INTO audit_log (staff_id, staff_name, action, entity_type, entity_id, description)
  VALUES (2, 'Nizam Arham', 'sale_void', 'sale', $SALE,
          '$INVOICE: reversed into payment request $QUO (it was rung up as a walk-in sale; it is made again as an online order for an international customer)');
COMMIT;
SQLEOF

echo; echo "Done."
$SQL -header -column "$DB" "SELECT invoice, status, sale_type, total, amount_paid, payment_status, quotation_valid_until FROM sales WHERE id = $SALE;"
$SQL -header -column "$DB" "SELECT COUNT(*) AS pieces_held, MIN(held_until) AS held_until FROM inventory WHERE held_for_sale_id = $SALE;"
echo
echo "Now open Payment requests, find $QUO and use Make sale: pick the customer, set the delivery courier and take the payment again."
