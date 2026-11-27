# Kash — privacy notice

> **DRAFT — not legal advice.** Check it with a lawyer in [COUNTRY] before giving it to a customer; privacy law differs from country to country. Words in [SQUARE BRACKETS] are for you to fill in. What it says about the program's behaviour was checked against the code on [DATE].

## The short version

Kash keeps a shop's information **on the shop's own computer**. [SELLER] ("we") **cannot see it**, and Kash **does not send anything to us** by itself. There is no usage tracking.

## Whose information, and what

Kash holds what the shop puts into it. Mostly that is:

- **The shop's own customers:** name, phone numbers, gender (if entered), addresses, loyalty points, what they bought and paid, any balance or store credit, and bank account details if a refund needs them.
- **The shop's suppliers:** name, phone, city, what was bought and paid, bank account details.
- **The shop's staff:** name, username, role, phone, address, ID number, salary and bank details, joined date, attendance, and when they signed in.
- **The shop's money:** cash book, cheques, courier settlements.

The **shop** decides what to put in and is responsible for it under the law that applies to it (it is the one that has a relationship with its customers). We provide the tool.

## Where it lives and who can see it

- **On the shop's computer**, in one database file, plus daily copies in the backup folder the shop chose (by default a folder on the same computer, or iCloud Drive on a Mac that uses it — which means **Apple's iCloud then holds those copies** under the shop's own Apple account).
- Inside Kash, people see only what their login allows: **cashiers** cannot see staff pay, the shop's money screens or settings; **admins** can.
- Passwords are stored **scrambled** (never readable, not even by us). After five wrong passwords a login is **locked for 15 minutes**. A staff member must choose their own password at first sign-in. The **audit log** records who did sensitive things.

## What leaves the computer, and when

Only when the shop uses a feature that needs it:

| Feature | What is sent | To whom |
|---|---|---|
| **Booking or tracking a parcel with Fardar or CityPak** (Sri Lanka) | The receiver's name, phone and address, parcel details and cash-on-delivery amount | That courier |
| **Emailing a backup** (only if the shop sets up a Gmail address and app password) | A copy of the whole database | The email addresses the shop chose, through Gmail |
| **WhatsApp links** ("Send via WhatsApp", customer reminders) | The message text and the customer's phone number, in a link opened in the user's own browser | WhatsApp (Meta) |
| **Installing or updating Kash** | Nothing about the shop; the installer downloads the program's standard parts from the public package registry | npm registry |
| **A support report** (`kash support`, only if the shop sends it) | Version, counts of records (not the records), settings with secrets blanked, and the end of the program's log | Us |
| **A backup the shop chooses to send us for help** | A copy of the database | Us — we will use it only to help, and delete it when finished [state how long] |

We do not sell information, and we do not use it for advertising.

## Keeping it and deleting it

The shop controls this. Inside Kash a customer can be deleted or deactivated; deleting a record does not remove it from **older backups**, which the shop should also delete if the law requires. Uninstalling Kash keeps the data unless the shop chooses to delete it.

## Rights of the shop's customers

A customer who wants to see, correct or delete what the shop holds about them should ask **the shop**; the shop can do it in Kash (the customer's page shows their details, orders and payments).

## Contact

[SELLER, address, email, phone] — for questions about this notice or about information you have sent us.
