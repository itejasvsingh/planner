// How Indian banks word their SMS and email alerts. Every message here is made up (invented names, accounts and
// references) in the layout the bank uses. When a bank changes its wording, add the new layout here first.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const jiti = require('jiti')(__filename);
const { parseTransactionSms, alertKind, normalizeAlert } = jiti(path.join(__dirname, '../lib/smsParse.ts'));
const { parseBankEmail, isCardPaymentReceived, isForeignSpend } = jiti(path.join(__dirname, '../lib/emailAlert.ts'));
const { accountLast4, creditCardOf, bankFromText, availableBalance } = jiti(path.join(__dirname, '../lib/accountParse.ts'));

// The Android app's own filter, with its rules read from the Kotlin source: every payment below has to get past it
const kt = fs.readFileSync(path.join(__dirname, '../align-native/modules/align-sms/android/src/main/java/expo/modules/alignsms/SmsForwarder.kt'), 'utf8');
const rule = {};
for (const m of kt.matchAll(/private val (\w+) = Regex\(\s*((?:"(?:\\.|[^"\\])*"\s*\+?\s*)+)/g)) rule[m[1]] = new RegExp([...m[2].matchAll(/"((?:\\.|[^"\\])*)"/g)].map((x) => JSON.parse(`"${x[1]}"`)).join(''), 'gi');
const has = (name, t) => { rule[name].lastIndex = 0; return rule[name].test(t); };
/** Same steps as looksLikeTransaction in SmsForwarder.kt. */
const phoneSends = (text) => {
  const t = text.normalize('NFKC').replace(rule.otpWarning, ' ');
  if (has('otp', t)) return false;
  if (!has('amount', t) && !has('bareAmount', t)) return false;
  if (has('verb', t)) return true;
  if (has('notDone', t)) return false;
  return has('balance', t) || (has('weakVerb', t) && has('txnKeyword', t));
};

const OUT = 'expense', IN = 'income';
// [bank, message, type, amount, name, account or card digits, reference]
const SMS = [
  ['HDFC UPI', 'Sent Rs.415.00\nFrom HDFC Bank A/C *4417\nTo GREEN LEAF CAFE\nOn 14/12/26\nRef 634811223344\nNot You?\nCall 18002586161/SMS BLOCK UPI to 7308080808', OUT, 415, /^Green Leaf Cafe$/, '4417', '634811223344'],
  ['HDFC credit card', 'Spent Rs.1249.50 On HDFC Bank Card 9021 At ..BOOK NOOK On 2026-12-14:18:22:09.Not You? To Block+Reissue Call 18002586161/SMS BLOCK CC 9021 to 7308080808', OUT, 1249.5, /^Book Nook$/, 'cc9021'],
  ['HDFC salary', 'Update! INR 72,500.00 deposited in HDFC Bank A/c XX4417 on 30-NOV-26 for NEFT Cr-CITI0100000-BLUE RIVER SOFTWARE-MY NAME-CITIN26123456789.Avl bal INR 91,200.10. Cheque deposits in A/C are subject to clearing', IN, 72500, /Blue River/, '4417'],
  ['HDFC interest', 'Update! INR 812.00 deposited in HDFC Bank A/c XX4417 on 30-SEP-26 for Interest paid till 30-SEP-2026.Avl bal INR 12,554.72. Cheque deposits in A/C are subject to clearing', IN, 812, /^Interest$/, '4417'],
  ['HDFC RuPay card on UPI', 'A transaction of Rs. 1,379.00 was made using your HDFC Bank Pixel Play Credit Card at busline.pay@axis via UPI 634899887766 on 16/12/26 at 21:37. Not you? Block your Card: https://hdfc.example/b or SMS BLOCKPCC 7788 to 7308080808', OUT, 1379, /Busline/, 'cc7788', '634899887766'],
  ['SBI UPI', 'Dear UPI user A/C X6610 debited by 86.0 on date 14Dec26 trf to RAVI TEA STALL Refno 634822113344. If not u? call 1800111109. -SBI', OUT, 86, /^Ravi Tea Stall$/, '6610', '634822113344'],
  ['SBI IMPS in', 'Dear Customer, Your a/c no. XXXXXXXX6610 is credited by Rs.2500.50 on 12-12-26 by a/c linked to mobile XXXXXXXXXX-MEERA NAIR (IMPS Ref no 634848508040).If not done by you, call 1800111109. -SBI', IN, 2500.5, /^Meera Nair$/, '6610', '634848508040'],
  ['SBI Card in styled letters', 'Rs.90.00 𝗌𝗉𝖾𝗇𝗍 𝗈𝗇 𝗒𝗈𝗎𝗋 𝖲𝖡𝖨 𝖢𝗋𝖾𝖽𝗂𝗍 𝖢𝖺𝗋𝖽 𝖾𝗇𝖽𝗂𝗇𝗀 3141 at CITY BAKERY on 13/12/26. 𝖳𝗋𝗑𝗇. 𝗇𝗈𝗍 𝖽𝗈𝗇𝖾 𝖻𝗒 𝗒𝗈𝗎?', OUT, 90, /^City Bakery$/, 'cc3141'],
  ['ICICI UPI', 'ICICI Bank Acct XX733 debited for Rs 240.00 on 12-Dec-26; SUNRISE MESS credited. UPI:634805532451. Call 18002662 for dispute. SMS BLOCK 733 to 9215676766.', OUT, 240, /^Sunrise Mess$/, '733', '634805532451'],
  ['ICICI card', 'INR 500.00 spent using ICICI Bank Card XX2468 on 06-Dec-26 on Daily Basket. Avl Limit: INR 1,50,000.00. If not you, call 1800 2662/SMS BLOCK 2468 to 9215676766.', OUT, 500, /^Daily Basket$/, 'cc2468'],
  ['ICICI ATM', 'ICICI Bank Acc XX733 debited Rs. 10,000.00 on 20-Dec-26 NFS*CASH WDL*. Avb Bal Rs. 3,943.84. To dispute Call 18002662 or SMS BLOCK 733 to 9215676766', OUT, 10000, /^ATM withdrawal$/, '733'],
  ['ICICI NEFT in', 'ICICI Bank Account XX733 credited:Rs. 6,000.00 on 24-Dec-26. Info NEFT-FDRLM4175907234-ANIL JOSEPH. Available Balance is Rs. 16,079.44.', IN, 6000, /^Anil Joseph$/, '733'],
  ['Axis UPI', 'INR 120.00 debited\nA/c no. XX5150\n01-12-26, 09:15:02\nUPI/P2M/634800011122/CORNER DAIRY\nNot you? SMS BLOCKUPI Cust ID to 919951860002\nAxis Bank', OUT, 120, /^Corner Dairy$/, '5150', '634800011122'],
  ['Axis card', 'Spent INR 562 Axis Bank Card no. XX8181 05-12-26 09:43:27 IST TOY WORLD Avl Limit: INR 21716.72 Not you? SMS BLOCK 8181 to 919951860002', OUT, 562, /^Toy World$/, 'cc8181'],
  ['Axis debit card', 'INR 209.00 debited from A/c no. XX312225 on BURGER POINT 04-12-2026 13:13:27 IST. Avl bal: INR 1200.00. Not you? SMS BLOCKCARD XX0023 to +919951860002 - Axis Bank', OUT, 209, /^Burger Point$/, '2225'],
  ['Kotak UPI', 'Sent Rs.51.00 from XXXXXX4242 to SURESH KUMAR on 03/12/2026. UPI ref no. 634804626824. Not you? Tap https://kotk.in/KOTAKD/abc to report -Kotak', OUT, 51, /^Suresh Kumar$/, '4242', '634804626824'],
  ['Kotak in', 'Received Rs.250.00 in your Kotak Bank AC X4242 from asha.rao@oksbi on 14-12-26.UPI Ref 634822222222. Not you, https://kotak.com/KBANKT/Fraud', IN, 250, /Asha/, '4242', '634822222222'],
  ['PNB', 'Ac XX3030 Debited with Rs.5000.00, 20-12-2026 07:47:16. Aval Bal Rs.27000.00 CR. Helpline 18001800/18002021-PNB', OUT, 5000, null, '3030'],
  ['PNB UPI in', 'A/c X3030 credited INR 125.00 From Hill Stores Ltd/UPI:634800000003. Bal INR 9000.00-PNB', IN, 125, /^Hill Stores$/, '3030', '634800000003'],
  ['Bank of Baroda', 'Rs.1500.00 transferred from A/c ...1919 to:Kiran Shah. Total Bal:Rs.15000.00CR. Avlbl Amt:Rs.15000.00(10-12-2026 10:30:00) - Bank of Baroda', OUT, 1500, /^Kiran Shah$/, '1919'],
  ['Bank of Baroda, paise', 'Rs..6 Credited to A/c ...1919 from:ACHCR/JIO FINANC. Total Bal:Rs.22976.31CR. Avlbl Amt:Rs.22976.31(26-12-2026 18:20:36) - Bank of Baroda', IN, 0.6, null, '1919'],
  ['BOBCARD', 'ALERT: INR 1,500.00 is spent on your BOBCARD ending 6262 at SHOE STREET on 25-12-2026 10:30:00. Available credit limit is Rs 42,981.46 -Bank of Baroda', OUT, 1500, /^Shoe Street$/, 'cc6262'],
  ['Canara', 'Dear Customer, Acct XXX505 Dr. INR 260.00 on 06/12/26 to LAKE MART; UPI: 634856789012; Bal INR 12,345.67.Not you? SMS BLOCKUPI to 9901771222-CanaraBank', OUT, 260, /^Lake Mart$/, '505', '634856789012'],
  ['Union', 'Union Bank of India A/c*1234 Dr Rs166.00 on 15-12-26 21:26 by MB 6600000000 PRIME PROVISIONS, Bal Rs137.57 Not U?Call 18002333/SMS BLOCK 1234 to 9223008486', OUT, 166, /^Prime Provisions$/, '1234'],
  ['Bank of India', 'Rs.200.00 debited A/cXX5468 and credited to MISAL HOUSE via UPI Ref No 634839383341 on 23Dec26. Call 18001031906, if not done by you. -BOI', OUT, 200, /^Misal House$/, '5468', '634839383341'],
  ['Indian Bank', 'Rs.2.00 credited to a/c *8175 on 07/12/2026 by a/c linked to VPA lights.pay3@axisbank (UPI Ref no 634808452805).Indian Bank', IN, 2, /Lights/, '8175', '634808452805'],
  ['IndusInd', 'A/C *XX2020 debited by Rs 1234.00 towards metro.card@icici. RRN: 634848508040. Not You? call 18602677777- IndusInd Bank.', OUT, 1234, /Metro/, '2020', '634848508040'],
  ['YES Bank card', 'INR 404.36 spent on YES BANK Card X3349 @UPI_R K FUEL PORT 24-12-2026 06:17:25 pm. Avl Lmt INR 211,476.24. SMS BLKCC 3349 to 9840909000 if not you', OUT, 404.36, /^R K Fuel Port$/, 'cc3349'],
  ['IDFC FIRST', 'Your A/C XXXXXXX7070 is credited by INR 125.50 on 01/12/26 for monthly interest. New Bal :INR 15125.50', IN, 125.5, /^Interest$/, '7070'],
  ['IDBI', 'IDBI Bank Acct XX1234 debited for Rs 500.00 on 31-Oct-26; Bal Rs 50000.00 PAPER HOUSE credited. UPI:634856789012. To Block UPI send SMS UPIBLOCK <Mob. No> to 07799726511 or call 18002094324-IDBI Bank', OUT, 500, /^Paper House$/, '1234', '634856789012'],
  ['Federal', "Priya, you've received INR 10,509.09 in your Account XXXXXXXX1896. Woohoo! It was sent by ARUN DAS on December 9, 2026. -Federal Bank", IN, 10509.09, /^Arun Das$/, '1896'],
  ['Federal e-mandate', 'Hi, payment of INR 199.00 for Movieflix via e-mandate ID: MF789XYZ on Federal Bank Debit Card 3456 is processed successfully. To manage, visit: https://www.sihub.in/managesi/federal T&CA - Federal Bank', OUT, 199, /^Movieflix$/],
  ['Scapia', "Hi! Your txn of ₹882.00 at Hilltop Cafe on your Scapia Federal Visa credit card was successful. And you've earned 10% rewards on this spend! Not you? Go to Scapia support. -Federal Bank", OUT, 882, /^Hilltop Cafe$/],
  ['AU', 'Dr INR 10.00 - AU A/c X4541 12-DEC-2026 UPI/DR/634841009000/ROLL CORNER/Y Bal INR 18,838.10 Fraud? Call 180012001200/SMS BLOCK UPI to 5676767', OUT, 10, /^Roll Corner$/, '4541', '634841009000'],
  ['Bandhan', 'INR 180.00 debited from A/c XXXXXXXXXX1234 towards UPI/DR/D634813240123/Fresh Farm Value 16-DEC-2026 . Clear Bal is INR 9999.99. Bandhan Bank', OUT, 180, /^Fresh Farm$/, '1234'],
  ['South Indian', 'UPI debit:INR Rs.250.50 in A/c X2468. Info:UPI/ICIC/634833444555/Plant Shop on 26-12-26 19:05:01. Final balance is Rs.34317.17 -South Indian Bank', OUT, 250.5, /^Plant Shop$/, '2468', '634833444555'],
  ['City Union', 'Your a/c no. XXXXXXXXXXX1234 is credited for Rs.111.00 on 01-12-2026 and debited from a/c no. XXXXXXXXXXX5678 (UPI Ref no 634856789012)', IN, 111, null, '1234', '634856789012'],
  ['Punjab & Sind', 'PSB000000000000002 A/C No **1111 Credited with Rs 500--NEFT/AXPS260760067935/HILL SCHOOL (CLR BAL 1800.63CR)(19-12-2026 06:51:51) Punjab&Sind Bank', IN, 500, /^Hill School$/, '1111'],
  ['UCO, paise', 'Your UCO Bank A/c XX1234 has been Debited with Rs..50 by Transfer.Avl Bal in your A/c is Rs.2,992.54.', OUT, 0.5, null, '1234'],
  ['Equitas', 'INR 978.00 debited from Equitas-1234 via UPI -Ref:634856789012 to Tiffin Box on 30-12-26.Bal INR 25,000.00.Not U?SMS BLOCK UPI to 7045030000', OUT, 978, /^Tiffin Box$/, '1234', '634856789012'],
  ['HSBC', 'HSBC: INR 1,234.56 is paid from your A/c 074-260***-006 to GARDEN CENTRE on 20-Dec-26. Your Avl Bal is INR 98,765.44 .', OUT, 1234.56, /^Garden Centre$/, '006'],
  ['Standard Chartered', 'Dear Customer, there is an NEFT credit of INR 48,796.00 in your account 123xxxx7655 on 1/12/2026.Available Balance:INR 97,885.05 -StanChart', IN, 48796, null, '7655'],
  ['Post office', 'Account No. XXXXXXXX1234 CREDIT with amount Rs. 5550.00 on 02-12-2026. Balance: Rs.40000.00. [S76543210]', IN, 5550, null, '1234'],
  ['slice', 'Rs. 100 sent from a/c xx2743 on 17-Dec-26 to Imran Sheikh (UPI Ref: 634851070000). Not you? Call 08048329999 - slice', OUT, 100, /^Imran Sheikh$/, '2743', '634851070000'],
  ['OneCard', "You've fueled up for Rs. 200.00 at Ring Road Fuels on card ending XX1234. Check here: 1crd.in/OneCrd/txns -OneCard", OUT, 200, /^Ring Road Fuels$/, 'cc1234'],
  ['Amazon Pay', 'Payment of Rs 85.25 using Apay Balance successful at Quick Basket. Updated Balance is Rs 1,200.00 - SMS by Juspay', OUT, 85.25, /^Quick Basket$/],
  ['PhonePe wallet', "You've paid Rs.14.36 via PhonePe wallet for KIRANA CORNER. Not you? Call us on 022-00000000. Remaining balance: Rs.0. To top-up click https://phone.pe/x", OUT, 14.36, /^Kirana Corner$/],
  ['a refund', 'Dear Customer, refund of INR 250 from Snack Shack has been credited to your IndusInd Bank Credit Card XX1234 on 11-Dec-26 and the refund amount has been adjusted against the outstanding on your card account - IndusInd Bank', IN, 250, /^Snack Shack$/],
  ['the balance first', 'Available balance INR 9750.00. INR 250.00 debited from A/c XX1234 to LAMP HOUSE.', OUT, 250, /^Lamp House$/, '1234'],
  ['an EMI due date', 'INR 5,000.00 debited from A/c XX1111 for EMI due on 05-10-26. Avl Bal INR 10,000.00', OUT, 5000, null, '1111'],
  ['an OTP warning', 'Rs.640.00 debited from A/c XX4821 on 12-12-26 to VPA greens@ybl. UPI Ref 634833445566. Never share OTP/PIN with anyone. -HDFC Bank', OUT, 640, /Greens/, '4821', '634833445566'],
];
for (const [name, text, type, amount, merchant, digits, ref] of SMS) test(`SMS: ${name}`, () => {
  assert.equal(phoneSends(text), true, 'the phone sends it');
  const got = parseTransactionSms(text);
  assert.ok(got, 'read');
  assert.deepEqual([got.type, got.amount], [type, amount]);
  if (merchant) assert.match(got.merchant, merchant);
  if (digits?.startsWith('cc')) assert.equal(creditCardOf(text)?.last4, digits.slice(2));
  else if (digits) assert.deepEqual([accountLast4(text), creditCardOf(text)], [digits, null]);
  if (ref) assert.equal(got.ref, ref);
});

// Understood, and nothing to record
const NOTHING = [
  ['card_payment', 'Payment of Rs.50000 has been successfully credited towards your ICICI Bank Credit Card. Your payment was settled in 3 seconds - CRED'],
  ['card_payment', "Yay! We've received your payment of ₹12,056.72 towards your Scapia Federal credit card. -Federal Bank"],
  ['card_payment', 'Payment of Rs 26,266.00 has been received on your ICICI Bank Credit Card XX9006 through Bharat Bill Payment System on 06-DEC-26.'],
  ['card_payment', 'Thank you Rs.668.79/- has been received as payment towards your PNB credit card XX1234 via Online Payment. Your available credit limit is Rs.50000. - PNB'],
  ['card_payment', 'Your payment of Rs.1,644.55 has been credited to your SBI Credit Card ending with 5667. Your available limit is Rs.48,355.45.'],
  ['notice', 'Dear Customer, Your NEFT of Rs 1,000.00 with UTR SBIN000000000000 DTD 01/12/2026 credited to Beneficiary AC NO. XX1111 at BKID0000000 on 01/12/2026 at 10:00 AM.-SBI'],
  ['notice', 'Anita Rao has received Rs 6000.000 from your A/c XX3343 via NEFT on 24-12-2026 22:04:04. Ref no. FDRLM4175007432 - Federal Bank'],
  ['notice', 'Auto Pay HDFC Bank NACH Mandate : Rs. 100000.00 UMRN:HDFC7031703262015557 To:ClearingHouse Freq ADHO received today for processing.'],
  ['notice', 'Your ASBA application for GOLDCO is received and Application value of Rs 14972 is blocked in your registered Bank account on 25/12/2026.'],
  ['notice', 'Unit Allotment Update: Your SIP purchase of Rs.499.98 in Example Index Fund DG has been processed at applicable NAV. The units will be alloted in 1-2 working days.'],
  ['notice', 'OTP123456 to confirm Rs. 5000 debited from your Kotak Bank a/c XX1111. Do not share it with anyone.'],
  ['notice', "You've paid Rs.250.00 to HILL SHOP via UPI from your bank account. Not you? Call us on 022-00000000."],
  ['foreign', 'Spent USD 100 Axis Bank Card no. XX8181 14-12-26 23:32:40 IST CLOUD HOST / Avl Limit: INR 57888.3 Not you? SMS BLOCK 8181 to 919951860002'],
  ['foreign', 'USD .28 spent using ICICI Bank Card XX3333 on 01-Dec-26 on CLOUD HOST. Avl Limit: INR 3,85,664.53. If not you, call 1800 2662'],
  [null, 'INR 587.64 for Mobile Recharge Limited will be auto-debited via Axis Bank Card no. XX8181 by 27-12-26. Please ensure sufficient limit/balance on your card/account to process the auto-debit.'],
  [null, 'UPDATE : You can convert your Credit Card xx0000 outstanding bill of Rs.27169.6 into SmartEMI of Rs.3282 + GST for 9 months. To use this service SMS "SMARTEMI YES". Ignore if any amount is already paid from your statement.'],
  [null, 'More spends, smaller payments. Convert Rs.3619 spent on your HDFC Bank Credit Card ending xx0000 to SmartEMI: https://hdfc.example/a T&C'],
  [null, 'Your transaction of INR 12,000 at LAPTOP HUB on Axis Bank Credit Card no. XX8181 was declined due to incorrect PIN.'],
];
for (const [kind, text] of NOTHING) test(`not recorded (${kind || 'nothing moved'}): ${text.slice(0, 50)}`, () => {
  assert.equal(parseTransactionSms(text), null);
  if (kind) assert.equal(alertKind(text), kind);
});

const EMAIL = [
  ['HDFC card', 'Alert : Update on your HDFC Bank Credit Card\nDear Customer,\nRs.850.00 is debited from your HDFC Bank Credit Card ending 9021 towards NOODLE BAR on 21 Dec, 2026 at 10:15:32.', OUT, 850, /^Noodle Bar$/],
  ['HDFC card, "without OTP" in the subject', 'A charge just happened on your Credit Card without OTP\nDear Card Member,\nThank you for using your HDFC Bank Card XX9021 for Rs. 2,417.92 at RAZ*SOFA RENTALS on 30-12-2026 13:39:19 .\nAuthorization code:- 445566', OUT, 2417.92, /^Sofa Rentals$/],
  ['HDFC UPI', 'You have done a UPI txn. Check details!\nDear Customer,\nRs.5000.00 is debited from your account ending 4417 towards VPA hill.stores@okaxis (Hill Stores) on 08-12-26.\nUPI transaction reference no.: 634800300400.', OUT, 5000, /^Hill Stores$/, '634800300400'],
  ['HDFC UPI in', "View: Account update for your HDFC Bank A/c\nDear Customer,\nGreetings from HDFC Bank!\nWe're writing to inform you that Rs.1250.00 has been successfully credited to your HDFC Bank account ending in 4417.\nTransaction Details:\na. Date: 07-12-26\nb. Sender: PARCEL CO (VPA: parcel.cod@hdfcbank)\nc. UPI Reference No.: 634800003333\nNeed Help?", IN, 1250, /^Parcel Co/, '634800003333'],
  ['HDFC RuPay card', "You have done a UPI txn. Check details!\nDear Customer,\nWe're sharing this alert to help you quickly check a recent UPI transaction made using your RuPay Credit Card.\nTransaction Details:\nRs.45.00 has been debited from your RuPay Credit Card (ending 9021)\nPaid to quickmart.pay@axisbank\nDate: 05-12-26\nUPI Transaction Reference Number: 634800001111", OUT, 45, /Quickmart/, '634800001111'],
  ['HDFC refund', 'A refund was processed to your Credit Card from the merchant\nDear Customer,\nA transaction reversal of Rs. 299.00 has been initiated to your HDFC Bank Credit Card ending 9021\nFrom Merchant: TRAVEL DESK\nDate Time: 12 Dec, 2026 at 14:05:11\nPlease allow up to 72 hours for the reversal to reflect in your card statement.', IN, 299, /^Travel Desk$/],
  ['HDFC transfer', 'Funds transfer alert\nDear Customer,\nINR 45,500.00 has been debited from your account ending xxxxxxxxxx4417 on 05-12-26 and credited to the account ending xxxxxxxxxx3456 via IMPS.\nIMPS Reference No: 634800001112', OUT, 45500, null, '634800001112'],
  ['ICICI card', 'Transaction alert for your ICICI Bank Credit Card\nDear Customer,\nYour ICICI Bank Credit Card XX2468 has been used for a transaction of INR 649.00 on Dec 20, 2026 at 21:14:09. Info: MOVIEFLIX.COM. The Available Credit Limit on your card is INR 2,10,450.00 and Total Credit Limit is INR 3,00,000.00.', OUT, 649, /Movieflix/],
  ['ICICI fund transfer', 'Online transfer\nDear Customer,\nYou have made an online ICICI fund transfer payment of Rs. 1,234.00 towards Sonia Ong from your ICICI Bank Savings Account XXXX4321 on Dec 28, 2026 at 04:30 p.m.. The Transaction ID is ABC1234567.\nIf you have not initiated this request, please call our Customer Care.', OUT, 1234, /^Sonia Ong$/],
  ['ICICI salary', 'Transaction alert for your ICICI Bank Account\nDear Customer,\nYour ICICI Bank Account XX733 has been credited with INR 1,25,000.00 on 01-Dec-26. Info: NEFT-CITIN26305123456-BLUE RIVER PVT LTD. The Available Balance is INR 2,34,567.00.', IN, 125000, /^Blue River$/],
  ['Axis card table', 'Transaction alert on Axis Bank Credit Card\nDear Customer,\nTransaction Amount: INR 2052\nMerchant Name: PYU*Shoe Street\nAxis Bank Credit Card No. XX8181\nDate & Time: 08-12-2026, 11:26:53 IST\nAvailable Limit: INR 1,00,000', OUT, 2052, /Shoe Street/],
  ['Axis card undone', 'Transaction alert on Axis Bank Credit Card\nDear Customer,\nTransaction Amount: INR 2052\nMerchant Name: SHOE STREET\nTransaction Status: REVERSED\nAxis Bank Credit Card No. XX8181\nDate & Time: 09-12-2026, 11:26:53 IST', IN, 2052, /Shoe Street/],
  ['Axis account', 'Debit transaction alert for Axis Bank A/c\nDear Customer,\nAmount Debited: INR 299.00\nAccount Number: XX5150\nDate & Time: 20-12-26, 13:05:47 IST\nTransaction Info: UPI/P2M/634877712345/CORNER DAIRY\nIf this transaction was not initiated by you, please call us.', OUT, 299, /^Corner Dairy$/, '634877712345'],
  ['Axis account in', 'Credit transaction alert for Axis Bank A/c\nDear Customer,\nAmount Credited: INR 2,000.00\nAccount Number: XX5150\nDate & Time: 18-12-26, 09:10:00 IST\nTransaction Info: UPI/P2A/634866654321/PRIYA S\nIf this transaction was not initiated by you, please call us.', IN, 2000, /^Priya S$/, '634866654321'],
  ['Kotak card', 'Transaction alert\nDear Customer,\nYour transaction of Rs.711.00 on Quick Basket using Kotak Bank Debit Card XX4455 on 12/12/2026 14:20:11 is successful. The transaction reference No is 634845678901 & Available balance is Rs.12345.67.', OUT, 711, /^Quick Basket$/, '634845678901'],
  ['Kotak UPI in', "UPI credit\nDear Customer,\nYou've received a UPI Credit in your Kotak A/c (XX4242).\nDate: 15-Dec-26\nAmount: ₹2500.50\nSender: ASHA RAO\nUPI Reference Number (RRN): 634888777666", IN, 2500.5, /^Asha Rao$/, '634888777666'],
  ['HSBC card', "Credit Card Transaction Alert\nDear Customer,\nWe're writing to confirm that your HSBC Credit Card xx1357 was used for a transaction of INR 499.00 at MOVIEFLIX on 14/12/26.\nAvailable limit: INR 1500000.00\nAmount due: INR 499.00", OUT, 499, /^Movieflix$/],
  ['HSBC account', 'HSBC account debit alert\nDear Customer,\nINR 899.00 has been debited from your account XXXXXX4680 on 07DEC26 for UPI payment to CITY GAS. UPI Ref 634898877665.', OUT, 899, /^City Gas$/, '634898877665'],
  ['IDFC FIRST card', 'Debit Alert\nDear Customer,\nTransaction Successful! INR 100.00 spent on your IDFC FIRST BANK Credit Card ending XX7070 at HILL SHOP on 01 DEC 2026 at 08:45 PM. Available Limit: INR 99999.99. Didn\'t make this transaction? Call us.', OUT, 100, /^Hill Shop$/],
  ['YES Bank account', 'Transaction alert\nDear Customer,\nAn amount of INR 4,321.00 has been credited to your A/C. No. XX9999 on 15-DEC-2026 09:15:45 on account of RENT. Available Balance on 15-DEC-26 is INR 8,765.43.', IN, 4321, null],
  ['SBI Card', 'Transaction Alert from SBI Card\nDear Cardholder,\nRs.1,500.00 spent on your SBI Credit Card ending 3141 at CITY BAKERY on 15/12/26. Trxn. not done by you? Report at https://sbicard.example', OUT, 1500, /^City Bakery$/],
  ['BOBCARD', 'Transaction alert\nDear Customer,\nThank you for using your BOBCARD **6262 for a transaction of INR 1,000.00 at shoestreet on 30-12-2026.\nFollowing this transaction, the available balance on your card is Rs 99,000.00, with a total outstanding of Rs 0.00.', OUT, 1000, /^shoestreet$/i],
  ['Bank of Maharashtra', 'Transaction alert\nDear Customer,\nYour A/c No xx 4521 debited by INR 2,500.00 on 15-DEC-2026 with UPI RRN :634856789012. A/c Bal is INR 12.50 CR and AVL Bal is INR 12.50 CR', OUT, 2500, null, '634856789012'],
  ['slice', '₹100 debited\nHey,\n₹100 debited from your slice savings account xx2743 via UPI.\nTo Hill Stores\nRRN 634811112222', OUT, 100, /Hill Stores/i, '634811112222'],
];
for (const [name, text, type, amount, merchant, ref] of EMAIL) test(`email: ${name}`, () => {
  assert.equal(isCardPaymentReceived(text), false);
  const got = parseBankEmail(text);
  assert.ok(got, 'read');
  assert.deepEqual([got.type, got.amount], [type, amount]);
  if (merchant) assert.match(got.merchant, merchant);
  if (ref) assert.equal(got.ref, ref);
});

test('emails that are not a payment of yours', () => {
  for (const paid of [
    'Payment received on your HDFC Bank Credit Card\nDear Customer,\nPayment of Rs. 32,500.00 has been received towards your HDFC Bank Credit Card ending 9021 on 15-12-2026. Thank you.',
    'Payment received\nDear Customer,\nPayment of INR 12,345 towards ICICI Bank Credit Card XX1234 has been received through UPI on December 15, 2026. Thank you.',
    'Payment received\nWe have received payment of Rs 2,500.00 for your ICICI Bank Credit Card Account XX 1234 by NEFT on December 2,2026.',
    'Thank you\nThank you for your payment of Rs.2537.75 for your Kotak Credit Card ending with xx7291 on 14-Dec-2026. Available credit limit is Rs.85000',
    'Payment received\nWe inform you that INR 12,345.00 was received on 05/12/2026 and was credited to your Equitas Credit Card XX9999.',
  ]) assert.deepEqual([isCardPaymentReceived(paid), parseBankEmail(paid)], [true, null], paid);
  const done = 'RTGS alert\nDear Customer,\nRTGS Transaction with reference number YESBR9999010100000000 for INR 12,345.00 has been credited to the beneficiary account number XXXXXXX9999 on 21-12-2026.';
  assert.equal(parseBankEmail(done), null);
  const abroad = 'Debit Alert\nDear Customer,\nSGD 12.34 has been spent on your IDFC FIRST Bank Credit Card ending in XXXX7070 at NOODLE HUT on 01-DEC-26 at 06:35 PM. Available Credit Limit: INR 99999.99.';
  assert.deepEqual([parseBankEmail(abroad), isForeignSpend(abroad)], [null, true]);
  assert.equal(parseBankEmail('OTP for transaction\nDear Customer,\n482913 is your OTP for a transaction of Rs. 4,999.00 at LAPTOP HUB on your HDFC Bank Credit Card ending 9021. Do not share it with anyone.'), null);
  assert.equal(parseBankEmail('Transaction declined\nYour transaction of INR 12,000 at LAPTOP HUB on Axis Bank Credit Card no. XX8181 was declined due to incorrect PIN.'), null);
});

test('a shop paid by credit card is a spend, not a payment of the card', () => {
  const t = 'Payment of Rs 640.00 successful at NOODLE BAR using your HDFC Credit Card XX9021.';
  assert.equal(alertKind(t), null);
  assert.equal(parseTransactionSms(t).type, OUT);
});

test('which bank: full names, banks not in the Gmail list, and the SMS sender id', () => {
  assert.equal(bankFromText('… -State Bank of India').id, 'sbi');
  assert.equal(bankFromText('Union Bank of India A/c*1234 Dr Rs166.00').id, 'union');
  assert.equal(bankFromText('… -South Indian Bank').name, 'South Indian Bank');
  assert.equal(bankFromText('Rs 500 debited from A/c XX1234', 'VM-HDFCBK-S').id, 'hdfc');
  assert.equal(bankFromText('Rs 500 debited from A/c XX1234 to HDFC Bank card', 'AX-ICICIT-S').id, 'icici', 'the sender beats a bank named in the text');
  assert.equal(bankFromText('Rs 500 debited from A/c XX1234', 'JD-SHOPIN-S'), null);
});

test('balances are still read, and tidying keeps ordinary amounts as they are', () => {
  assert.equal(availableBalance('Rs.80.00 Dr. from A/c XX123456 on 12-12-2026. AvlBal:Rs1234.56. Ref:634811012345 -Bank of Baroda').balance, 1234.56);
  assert.equal(normalizeAlert('Rs.500 and Rs. 12.50 and INR Rs.1,500.00'), 'Rs.500 and Rs. 12.50 and Rs 1,500.00');
});

test('the phone keeps codes and personal texts to itself', () => {
  assert.equal(phoneSends('482913 is the OTP for transaction of INR 2,499.00 on your HDFC Bank Card ending 4821. Do not share OTP with anyone.'), false);
  assert.equal(phoneSends('Happy birthday! Party at 8, bring 2 cakes'), false);
  assert.equal(phoneSends('Your order of Rs 499 has been shipped'), false);
});
