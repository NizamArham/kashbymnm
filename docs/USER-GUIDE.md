# Kash — user guide

Kash runs your shop: stock, the till, customers, suppliers, deliveries and the shop's money, in one place that everyone in the shop opens in a web browser. This guide walks through setting up and the everyday jobs. (Installing Kash is in **READ ME FIRST**.)

Names in **bold** are the menu items and buttons as you'll see them.

---

## 1. Your first hour

1. **Sign in** with the username and temporary password the installer gave you. Kash asks you to **choose your own password** straight away.
2. On the home screen, the **"Let's get your shop ready"** list shows what to set up. Each line takes you to the right place; it disappears by itself once you make your first sale (or you can hide it with the ✕).
3. **Admin → General settings → Business Info.** Enter your shop's address, phone, email and bank details — they're printed on receipts. Upload your **logo**. Check **Country and currency**: it sets the money sign (£, $, Rs., AED…), the phone code and what "overseas" means for deliveries.
4. **Bring in what you already have** (next section), or add things one at a time.
5. **Directory → Staff → Add staff** for everyone who will use the till.
6. Open the till — **POS → Checkout** — and make a test sale.

## 2. Bringing your lists in from a spreadsheet

**Admin → General settings → Import.** Do these in order:

| | |
|---|---|
| **1. Suppliers** | Name, phone, city, notes |
| **2. Products and stock** | One line per size and colour: product, brand, category, sub-category, who it's for (Men/Women/Kids), size, colour, quantity, cost price, selling price, supplier |
| **3. Customers** | Name, phones, gender, loyalty points they already have, address |
| **4. Money you start with** | Cash in the till and the balance in the bank |

For each one: **Download the template**, put your lines in it, save it as **CSV** (Excel: *File → Save As → CSV UTF-8*), and **Choose your file**.

- Kash **checks the whole file first** and tells you exactly what it will do — or what's wrong, with the row number. If anything is wrong, **nothing is imported**; fix the spreadsheet and choose it again.
- Each piece of stock gets its own **barcode** (print or stick them on later). The stock is recorded as already paid for, so nothing shows as owed to a supplier and your Cash Book isn't touched.
- A copy of your data is saved just before every import, so a mistake can be undone (ask whoever supports you).
- Products can be told apart by name and brand: importing a product you already have is refused (add more of it from **Purchases** instead).

## 3. People and what they may do

There are two kinds of login:

- **Admin** — everything, including money, staff, settings and reports.
- **Cashier (staff)** — the till, customers, shipping and the daily jobs; not the owner's money screens, other people's logins or settings.

Good to know:

- **Directory → Staff** makes logins. The password you type is only a *first* one — the person chooses their own when they first sign in. **Reset password** works the same way.
- **Everyone has their own login.** What people do is recorded under their name in **Admin → Audit Log**.
- **Too many wrong passwords locks a login for 15 minutes** (an admin can open it at once from the Staff page: expand the person, **Unlock**).
- **Cashier mode** (the swap button at the bottom of the menu): an admin can work the till as a cashier — admin screens close — and needs their password to go back.
- **Admin approval at the till.** Some things a cashier can't do alone — selling on credit, free delivery, an item that isn't in stock, a damaged or missing returned item, looking at older sales, and some discounts. Kash asks for **any admin's password**, typed right there. It approves that one action only, and the audit log shows who approved it.

## 4. Stock

- **Inventory** shows what you have, by category and for Men/Women/Kids; **Manage** is where products are added and edited.
- **Add a product** one at a time with the **Add product** button on **Manage**: its details, then each size and colour and how many. **Purchases** is for stock you buy later; a purchase can wait as "awaiting sorting" until you've counted it into products.
- **Not in stock** (under POS): when a customer wants something you don't have on the shelf but can get from a supplier today — sell it now and settle with the supplier later, or hold it.
- **Weekly recount** and **Shrinkage** (from the ⋮ menu in Inventory): count one product a week, size by size and colour by colour; differences are for you to decide. Shrinkage shows what went missing, damaged or was given away, month by month.
- **Find** (top of the menu): look up anything by name, barcode, invoice number, customer or phone number.

## 5. Selling

**POS → Checkout.** Scan a barcode or type to search; **Browse products** lets you pick. Choose **In-Store** or **Online Order**.

- Add a **customer** (they earn loyalty points; a phone number belongs to one customer only). **Redeem** points as store credit from the customer's box.
- Discounts: a **coupon code**, a **gift voucher**, or a manual discount (some may need an admin's approval).
- **Checkout** takes the payment — cash, card, bank transfer — or leaves a balance owing (a "credit" sale). A customer can pay part now and the rest later.
- Afterwards, **Get receipt**: A4 invoice, 80 mm till receipt, or a WhatsApp message.
- **Payment requests** (POS menu): a price quote you send a customer to pay first by bank transfer; it becomes a sale when the money arrives.
- **Sale History** lists every sale, with filters and a printable report.

## 6. After the sale

- **Returns** — start from the sale. Returns and exchanges, in the shop or by courier, go to an admin for approval when a cashier starts them. A returned piece comes back to stock if it's fine, or is written off if it's damaged.
- A customer's page (**Directory → Customers → the person**) shows their orders, payments, points and any balance or store credit; **Customer statement** prints their account.

## 7. Deliveries and couriers

**Shipments → Deliveries** follows an online order: *Pending → Packed → Dispatched → Delivered*. **Pack** it, print the **waybill**, hand it to the courier, and mark it dispatched.

- **Delivery Partners** (admin) is the list of couriers and riders you use, with their rates and waybill codes. Add your own.
- **Waybill Generator** makes a label without an order.
- **Courier settlements** (admin) tracks cash a courier collected for you and what they still owe.
- Fardar and CityPak (Sri Lanka) can book and track parcels from inside Kash once their key is in the settings file.

## 8. Money

- **Finance → Cash Book** — every cash and bank movement, with the balance. **Add entry** for expenses and other income; sales and supplier payments appear by themselves.
- **Finance → Cheques** — cheques you receive and the ones you write, and whether they've cleared or bounced.
- **Directory → Suppliers → Payments** — what you owe each supplier and what you've paid.
- **Analytics** (admin) — revenue, cost, profit and margin by period, product, brand and category.

## 9. Attendance

**Admin → Attendance** — mark who was present, absent, on leave or half-day, by day or month, and print the monthly register.

## 10. Keeping it safe

- **A backup is saved every day** (the location is printed at the end of the install and shown under **General settings → Backup**; the newest 30 are kept). **Copy the backup folder to a USB drive now and then** — a backup on the same computer won't help if the computer is lost.
- **Email backup now** (General settings → Backup) sends a copy to your email once you've put a Gmail address and app password in the settings file.
- **Updating Kash**: open the new download's **Install Kash**. Your data and settings are kept, and a copy of your data is saved first.
- **Forgot a password?** An admin: **Directory → Staff → the person → Reset password**. If it's the only admin: on the computer, `~/Kash/kash reset-password <username>`.
- **Something wrong?** `~/Kash/kash support` makes a report (no customer details, no passwords) to send to whoever supports you.

## 11. Shortcuts

**General settings → Reference** lists the keyboard shortcuts (for example Alt or ⌘ with a letter to jump between screens, and **/** to search a list).

## 12. Common questions

**The sign-in page says "Too many wrong tries".** Wait 15 minutes, or ask an admin to **Unlock** you.

**A phone number is refused: "already belongs to…".** One number can belong to only one customer — search for them in **Customers**.

**Prices don't show cents.** Kash shows amounts as whole numbers or with the decimals they have; it doesn't pad to two decimals.

**Another computer can't open Kash.** Use the address the installer printed (`http://<this-computer>.local:4000`), on the same Wi-Fi, and allow incoming connections for Node if the Mac asks.
