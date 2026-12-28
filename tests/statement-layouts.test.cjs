// Statement PDFs in the layouts Indian banks and card issuers use. Every one is made up: words placed on a page the way
// the bank places them (x across, y up), as a PDF reader gives them. Add a layout here when one can't be read.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const jiti = require('jiti')(__filename);
const { linesFromItems, upright, cleanNarration } = jiti(path.join(__dirname, '../lib/statementParse.ts'));
const { readRows } = jiti(path.join(__dirname, '../lib/statementLedger.ts'));

/** Rows of [x, text] pairs, top to bottom, 14 apart (a number instead of a row moves down that much). `r:` = right-aligned at x. */
const page = (rows, no = 1, top = 780) => {
  const out = [];
  let y = top;
  for (const row of rows) {
    if (typeof row === 'number') { y -= row; continue; }
    for (const [x, str, right] of row) { const w = str.length * 4.6; out.push({ str, x: right ? x - w : x, y, w, page: no }); }
    y -= 14;
  }
  return out;
};
const R = true;
const brief = (r) => [r.date, r.type, r.amount];
const D = 'expense', C = 'income';

const LAYOUTS = {
  'ICICI account (DATE MODE PARTICULARS, B/F first)': [page([
    [[40, 'Statement of Transactions in Savings Account Number: XXXXXXXX0733 in INR for the period December 01, 2026 - December 31, 2026']],
    [[40, 'DATE'], [90, 'MODE**'], [150, 'PARTICULARS'], [400, 'DEPOSITS', R], [480, 'WITHDRAWALS', R], [560, 'BALANCE', R]],
    [[40, '01-12-2026'], [150, 'B/F'], [560, '10,000.00', R]],
    [[40, '02-12-2026'], [150, 'UPI/634800000001/lunch/mess@ybl/Axis Bank'], [480, '240.00', R], [560, '9,760.00', R]],
    [[40, '05-12-2026'], [90, 'NEFT'], [150, 'NEFT-CITIN26305-BLUE RIVER SOFTWARE'], [400, '50,000.00', R], [560, '59,760.00', R]],
    [[40, 'Total:'], [400, '50,000.00', R], [480, '240.00', R], [560, '59,760.00', R]],
  ]), [['2026-12-02', D, 240], ['2026-12-05', C, 50000]]],

  'ICICI account (serial number and two dates first)': [page([
    [[40, 'Statement of account for the period 01/12/2026 to 31/12/2026']],
    [[30, 'S No.'], [65, 'Value Date'], [125, 'Transaction Date'], [205, 'Cheque Number'], [275, 'Transaction Remarks'], [490, 'Withdrawal Amount (INR)', R], [600, 'Deposit Amount (INR)', R], [680, 'Balance (INR)', R]],
    [[30, '1'], [65, '02/12/2026'], [125, '02/12/2026'], [200, '-'], [275, 'UPI/HILL SHOP/hill@ybl'], [490, '240.00', R], [600, '0.00', R], [680, '9,760.00', R]],
    [[30, '2'], [65, '05/12/2026'], [125, '05/12/2026'], [200, '-'], [275, 'NEFT-ACME'], [490, '0.00', R], [600, '1,000.00', R], [680, '10,760.00', R]],
  ]), [['2026-12-02', D, 240], ['2026-12-05', C, 1000]]],

  'ICICI card (serial after the date, points, CR for credits)': [page([
    [[40, 'CREDIT CARD STATEMENT'], [300, 'STATEMENT DATE December 18, 2026']],
    [[40, 'Total Amount due'], [200, 'Minimum Amount due'], [360, 'Credit Limit']],
    [[40, '3,449.00'], [200, '200.00'], [360, '1,50,000.00']],
    [[40, 'Date'], [100, 'SerNo.'], [170, 'Transaction Details'], [380, 'Reward', R], [470, 'Intl.# amount', R], [560, 'Amount (in`)', R]],
    [[40, '03/12/2026'], [100, '10456789012'], [170, 'NOODLE BAR DELHI IN'], [380, '12', R], [560, '450.00', R]],
    [[40, '06/12/2026'], [100, '10456789013'], [170, 'CLOUD HOST US'], [380, '60', R], [470, '35.00 USD', R], [560, '2,999.00', R]],
    [[40, '08/12/2026'], [100, '10456789014'], [170, 'BBPS Payment received'], [560, '5,000.00 CR', R]],
  ]), [['2026-12-03', D, 450], ['2026-12-06', D, 2999], ['2026-12-08', C, 5000]]],

  'SBI account (the year on the next line)': [page([
    [[40, 'Account Statement from 1 Dec 2026 to 31 Dec 2026']],
    [[40, 'Txn Date'], [95, 'Value'], [150, 'Description'], [300, 'Ref No./Cheque'], [410, 'Debit', R], [480, 'Credit', R], [560, 'Balance', R]],
    8,
    [[40, '2 Dec'], [95, '2 Dec'], [150, 'TO TRANSFER-'], [410, '86.00', R], [560, '914.00', R]],
    [[40, '2026'], [95, '2026'], [150, 'UPI/DR/634822113344/RAVI TEA']],
    10,
    [[40, '9 Dec'], [95, '9 Dec'], [150, 'BY TRANSFER-'], [480, '500.00', R], [560, '1,414.00', R]],
    [[40, '2026'], [95, '2026'], [150, 'UPI/CR/634822113355/MEERA']],
  ]), [['2026-12-02', D, 86], ['2026-12-09', C, 500]]],

  'SBI Card (single letter D / C)': [page([
    [[40, 'SBI Card Monthly Statement'], [300, 'Statement Date 20 Dec 2026']],
    [[40, 'Total Amount Due'], [200, 'Minimum Amount Due'], [360, 'Credit Limit']],
    [[40, 'Date'], [110, 'Transaction Details'], [560, 'Amount ( ` )', R]],
    [[40, '04 Dec 26'], [110, 'CITY BAKERY BHOPAL MP'], [560, '90.00 D', R]],
    [[40, '07 Dec 26'], [110, 'PAYMENT RECEIVED 000PP1234567'], [560, '1,500.00 C', R]],
  ]), [['2026-12-04', D, 90], ['2026-12-07', C, 1500]]],

  'Axis account': [page([
    [[40, 'Statement of Axis Account No : XXXXXXXXXXX5150 for the period (From : 01-12-2026 To : 31-12-2026)']],
    [[40, 'Tran Date'], [100, 'Chq No'], [160, 'Particulars'], [410, 'Debit', R], [480, 'Credit', R], [550, 'Balance', R], [560, 'Init.']],
    [[160, 'OPENING BALANCE'], [550, '1,000.00', R]],
    [[40, '03-12-2026'], [160, 'UPI/P2M/634877712345/CORNER DAIRY'], [410, '120.00', R], [550, '880.00', R], [570, '1234']],
    [[40, '04-12-2026'], [160, 'IMPS/P2A/634877712399/ASHA'], [480, '20.00', R], [550, '900.00', R], [570, '1234']],
    [[160, 'CLOSING BALANCE'], [550, '900.00', R]],
  ]), [['2026-12-03', D, 120], ['2026-12-04', C, 20]]],

  'Axis card (Dr / Cr, merchant category)': [page([
    [[40, 'Flipkart Axis Bank Credit Card Statement'], [360, 'Statement Generation Date 15/12/2026']],
    [[40, 'Total Payment Due'], [200, 'Minimum Payment Due'], [360, 'Credit Limit']],
    [[40, 'DATE'], [110, 'TRANSACTION DETAILS'], [330, 'MERCHANT CATEGORY'], [560, 'AMOUNT (RS.)', R]],
    [[40, '05/12/2026'], [110, 'TOY WORLD,MUMBAI'], [330, 'MISCELLANEOUS'], [560, '562.00 Dr', R]],
    [[40, '09/12/2026'], [110, 'TOY WORLD REFUND'], [330, 'MISCELLANEOUS'], [560, '62.00 Cr', R]],
  ]), [['2026-12-05', D, 562], ['2026-12-09', C, 62]]],

  'Kotak account (one amount column with (Dr) and (Cr))': [page([
    [[40, 'Account Statement'], [300, 'Period : 01-12-2026 to 31-12-2026']],
    [[40, 'Date'], [110, 'Narration'], [280, 'Chq/Ref No'], [480, 'Withdrawal (Dr)/ Deposit (Cr)', R], [570, 'Balance', R]],
    [[40, '03-12-2026'], [110, 'UPI/SURESH KUMAR/634804626824'], [280, 'UPI-6348'], [480, '51.00(Dr)', R], [570, '949.00(Cr)', R]],
    [[40, '06-12-2026'], [110, 'NEFT ACME'], [280, 'NEFTINW'], [480, '700.00(Cr)', R], [570, '1,649.00(Cr)', R]],
  ]), [['2026-12-03', D, 51], ['2026-12-06', C, 700]]],

  'Kotak account (row number, "03 Dec 2026")': [page([
    [[40, 'Account Statement 01 Dec 2026 - 31 Dec 2026']],
    [[30, '#'], [55, 'Date'], [130, 'Description'], [300, 'Chq/Ref. No.'], [430, 'Withdrawal (Dr.)', R], [500, 'Deposit (Cr.)', R], [570, 'Balance', R]],
    [[30, '-'], [55, '-'], [130, 'Opening Balance'], [570, '1,000.00', R]],
    [[30, '1'], [55, '03 Dec 2026'], [130, 'UPI/SURESH KUMAR'], [300, 'UPI-634804626824'], [430, '51.00', R], [570, '949.00', R]],
    [[30, '2'], [55, '06 Dec 2026'], [130, 'NEFT ACME'], [300, 'N1234'], [500, '700.00', R], [570, '1,649.00', R]],
  ]), [['2026-12-03', D, 51], ['2026-12-06', C, 700]]],

  'HDFC card (date | time, rupee printed as C, + for credits)': [page([
    [[40, 'Swiggy HDFC Bank Credit Card Statement'], [360, 'Statement Date 21 Dec, 2026']],
    [[40, 'TOTAL AMOUNT DUE'], [200, 'MINIMUM DUE'], [360, 'TOTAL CREDIT LIMIT']],
    [[40, 'DATE & TIME'], [150, 'TRANSACTION DESCRIPTION'], [440, 'AMOUNT'], [560, 'PI']],
    [[40, '10/12/2026| 18:22'], [150, 'BOOK NOOKBANGALORE'], [440, 'C 1,249.50'], [560, 'l']],
    [[40, '12/12/2026| 09:05'], [150, 'CREDIT CARD PAYMENTNet Banking (Ref# 0000)'], [430, '+  C 8,450.00'], [560, 'l']],
  ]), [['2026-12-10', D, 1249.5], ['2026-12-12', C, 8450]]],

  'American Express (month first, no year, CR on its own line)': [page([
    [[40, 'Membership Rewards Credit Card Statement'], [360, 'Date 20/12/2026']],
    [[40, 'Credit Limit Rs'], [200, 'Minimum Payment Due']],
    [[40, 'Details'], [560, 'Amount Rs', R]],
    [[40, 'December 4'], [120, 'GARDEN CENTRE'], [240, 'MUMBAI'], [560, '1,234.56', R]],
    [[40, 'December 9'], [120, 'PAYMENT RECEIVED. THANK YOU'], [560, '3,000.00', R]],
    [[560, 'CR', R]],
  ]), [['2026-12-04', D, 1234.56], ['2026-12-09', C, 3000]]],

  'an app card (day and month only, across the new year)': [page([
    [[40, 'OneCard Credit Card Statement'], [300, '16 Dec 2026 - 15 Jan 2027']],
    [[40, 'Total amount due'], [200, 'Minimum amount due'], [360, 'Credit limit']],
    [[40, '28 Dec'], [120, 'Ring Road Fuels'], [560, '₹200.00', R]],
    [[40, '02 Jan'], [120, 'Tiffin Box'], [560, '₹150.00', R]],
  ]), [['2026-12-28', D, 200], ['2027-01-02', D, 150]]],

  "slice (whole rupees, one decimal, wrapped details, two balances on top)": [[...page([
    [[40, 'Total atom closing balance'], [420, '₹305.20'], [470, '•'], [480, '₹1.15 interest']], 20,
    [[40, 'Savings account']],
    [[50, 'Opening balance'], [180, 'Total credits'], [300, 'Interest earned'], [420, 'Total debits'], [520, 'Closing balance']],
    [[55, '₹8,210.35'], [185, '₹650'], [305, '₹4.07'], [425, '₹1,512.7'], [525, '₹7,351.72']],
    [[50, '₹305.20'], [90, 'is on hold and will be accessible once released. Your active balance is'], [420, '₹7,046.52']],
    [[40, 'DATE'], [130, 'DETAILS'], [370, 'REF NO.'], [500, 'AMOUNT', R], [590, 'BALANCE', R]], 10,
    [[40, "01 Nov '26"], [130, 'Interest Cr. for 31-Oct-2026'], [370, '20261101000000101'], [500, '₹2.05', R], [590, '₹8,212.40', R]], 14,
    [[40, "01 Nov '26"], [130, 'UPI-Debit-633511110001-ANIL MEHTA-D'], [370, '20261101000000202'], [500, '-₹97', R], [590, '₹8,115.40', R]],
    [[130, 'CDE0000022-anilmehta.x@okbank-Paym']], [[130, 'ent from slice']], 14,
    [[40, "01 Nov '26"], [130, 'Round ups'], [370, '1000000031'], [500, '-₹3', R], [590, '₹8,112.40', R]], 14,
    [[40, "02 Nov '26"], [130, 'Interest Cr. for 01-Nov-2026'], [370, '20261102000000103'], [500, '₹2.02', R], [590, '₹8,114.42', R]], 30,
    [[40, 'Need help? Contact our support team at help@slice.bank.in or +91-0000000000']],
    [[40, 'For grievance redressal, contact Mr. Some Person on +91 0000000000']],
  ]), ...page([
    [[40, 'slice'], [480, "1 Nov '26 - 30 Nov '26"]], [[560, '2/8']], 14,
    [[40, 'DATE'], [130, 'DETAILS'], [370, 'REF NO.'], [500, 'AMOUNT', R], [590, 'BALANCE', R]], 10,
    [[40, "02 Nov '26"], [130, 'UPI-Debit-633611110002-TRAIN FOOD'], [370, '20261102000000204'], [500, '-₹1,408.7', R], [590, '₹6,705.72', R]],
    [[130, 'CATER-ABCD0000001-x.y0000000000001']], [[130, '234@okbank-Payment']], 14,
    [[40, "03 Nov '26"], [130, 'Round ups'], [370, '1000000042'], [500, '-₹4', R], [590, '₹6,701.72', R]], 14,
    [[40, "04 Nov '26"], [130, 'UPI-Credit-633811110003-MEERA NAIR-'], [370, '20261104000000305'], [500, '₹650', R], [590, '₹7,351.72', R]],
    [[130, 'WXYZ0001234-XXXXXX0000@okbank-Paid']],
  ], 2)], [['2026-11-01', C, 2.05], ['2026-11-01', D, 97], ['2026-11-01', D, 3], ['2026-11-02', C, 2.02], ['2026-11-02', D, 1408.7], ['2026-11-03', D, 4], ['2026-11-04', C, 650]]],

  'SBI e-statement (date, details and amounts on lines of their own, "-" for empty)': [page([
    [[40, 'Welcome Mr. Some Person'], [400, 'As on 30-11-26']],
    [[40, 'SAVING ACCOUNT'], [200, 'XXXXXXX6610'], [400, 'Balance'], [500, '1,325.21']],
    [[40, 'TRANSACTION DETAILS']],
    [[40, 'Your Opening Balance on 01-11-26:'], [500, '326.21', R]],
    [[40, 'Date'], [110, 'Transaction Reference'], [300, 'Ref.No./Chq.No.'], [430, 'Credit', R], [500, 'Debit', R], [580, 'Balance', R]], 6,
    [[40, '04-11-26']],
    [[110, 'APY_NOV26_Mont_1000_500000000']],
    [[330, '-'], [430, '-', R], [500, '90.00', R], [580, '236.21', R]], 10,
    [[40, '25-11-26'], [110, 'INTEREST CREDIT'], [330, '-'], [430, '3.00', R], [500, '-', R], [580, '239.21', R]], 10,
    [[40, '26-11-26'], [110, 'WDL TFR UPI/DR/633012345678/RAVI TEA'], [330, '-'], [430, '-', R], [500, '14.00', R], [580, '225.21', R]],
    [[110, 'STALL/YESB/ravi@ybl/Pay']], 10,
    [[40, '28-11-26'], [110, 'DEP TFR UPI/CR/633012345699/MEERA/SBIN'], [330, '-'], [430, '1,100.00', R], [500, '-', R], [580, '1,325.21', R]],
    [[40, 'Your Closing Balance on 30-11-26:'], [500, '1,325.21', R]],
    [[40, '*All dates are in DD-MM-YY format']],
    [[40, 'TRANSACTION OVERVIEW']],
    [[40, 'Deposits'], [200, '1,103.00'], [300, 'Withdrawals'], [420, '104.00']],
  ]), [['2026-11-04', D, 90], ['2026-11-25', C, 3], ['2026-11-26', D, 14], ['2026-11-28', C, 1100]]],

  'Bank of Baroda (one amount a row, balance with Cr)': [page([
    [[40, 'Statement Period from Nov 01, 2026 to Nov 30, 2026']],
    [[40, 'Statement of transactions in Savings Account 12340100001919 in INR for the period Nov 01, 2026 - Nov 30, 2026']],
    [[40, 'DATE'], [110, 'NARRATION'], [310, 'CHQ.NO.'], [430, 'WITHDRAWAL (DR)', R], [500, 'DEPOSIT (CR)', R], [585, 'BALANCE', R]],
    [[40, '01-11-2026'], [110, 'Opening Balance'], [585, '506.00 Cr', R]],
    [[40, '03-11-2026'], [110, 'UPI/630700000001/09:12:44/UPI/shop@ybl/UPI'], [430, '100.00', R], [585, '406.00 Cr', R]],
    [[40, '09-11-2026'], [110, 'NEFT-SBIN526-MEERA NAIR-RENT'], [500, '1,000.00', R], [585, '1,406.00 Cr', R]],
    [[110, 'FOR NOVEMBER 2026']],
    [[40, '30-11-2026'], [110, 'Closing Balance'], [585, '1,406.00 Cr', R]],
    [[40, 'ABBREVIATIONS USED : BNA - Cash Deposit, CDAR - Cash Withdrawal']],
  ]), [['2026-11-03', D, 100], ['2026-11-09', C, 1000]]],

  'PNB (2026/12/02, details last)': [page([
    [[40, 'Account Statement for the Account: XXXXXXXX3030   Statement For: 2026/12/01 to 2026/12/31']],
    [[40, 'Transaction Date'], [150, 'Cheque Number'], [290, 'Withdrawal', R], [360, 'Deposit', R], [440, 'Balance', R], [460, 'Narration']],
    [[40, '2026/12/02'], [290, '125.00', R], [440, '9,000.00 Cr.', R], [460, 'UPI/DR/633600000001/HILL']], [[460, 'STORES/UTIB/x@ybl']],
    [[40, '2026/12/08'], [360, '500.00', R], [440, '9,500.00 Cr.', R], [460, 'IMPS-IN/633600000009']],
  ]), [['2026-12-02', D, 125], ['2026-12-08', C, 500]]],

  'Paytm (the time under the date, signs, Rs.)': [page([
    [[40, 'Account statement for: 01 Dec 2026 to 31 Dec 2026']],
    [[40, 'DATE & TIME'], [150, 'TRANSACTION DETAILS'], [470, 'AMOUNT', R], [580, 'AVAILABLE BALANCE', R]],
    [[40, '03 Dec 2026'], [150, 'Money sent to Ravi'], [470, '- Rs.250.00', R], [580, 'Rs.1,750.00', R]], [[40, '5:00 PM'], [150, 'UPI Ref: 633700000001']], 8,
    [[40, '04 Dec 2026'], [150, 'Money received from Meera'], [470, '+ Rs.1,000', R], [580, 'Rs.2,750.00', R]], [[40, '9:12 AM']],
  ]), [['2026-12-03', D, 250], ['2026-12-04', C, 1000]]],

  'Federal / Jupiter (amounts under the details, 0 for empty, CR after the balance)': [page([
    [[40, 'ACCOUNT STATEMENT'], [300, 'Statement Period: 08/11/2026 to 07/12/2026']],
    [[40, 'Date'], [100, 'Value Date'], [170, 'Particulars'], [300, 'Tran Type'], [350, 'Tran ID'], [450, 'Withdrawals', R], [510, 'Deposits', R], [570, 'Balance', R], [580, 'DR/CR']],
    [[40, '09/11/2026'], [100, '09/11/2026'], [170, 'UPIOUT/640630841010/vy-']], [[170, 'apar.1@hdfcbank/UPI']],
    [[300, 'TFR'], [350, 'S1234567'], [450, '150.00', R], [510, '0', R], [570, '850.00', R], [580, 'CR']], 8,
    [[40, '11/11/2026'], [100, '11/11/2026'], [170, 'UPI IN/640630841999/meera-']], [[170, 'n@okaxis/Pay']],
    [[300, 'TFR'], [350, 'S1234599'], [450, '0', R], [510, '60.00', R], [570, '910.00', R], [580, 'CR']],
  ]), [['2026-11-09', D, 150], ['2026-11-11', C, 60]]],

  'Indian Bank (INR before each amount, "-" for empty)': [page([
    [[40, 'ACCOUNT ACTIVITY'], [300, 'From 01 Dec 2026 To 31 Dec 2026']],
    [[40, 'Date'], [120, 'Transaction Details'], [410, 'Debits', R], [490, 'Credits', R], [580, 'Balance', R]],
    [[40, '05 Dec 2026'], [120, 'UPI/633900000001/DR/LAMP HOUSE'], [410, 'INR 2.00', R], [490, '-', R], [580, 'INR 98.00', R]],
    [[40, '06 Dec 2026'], [120, 'TRANSFER FROM MEERA'], [410, '-', R], [490, 'INR 10.00', R], [580, 'INR 108.00', R]],
  ]), [['2026-12-05', D, 2], ['2026-12-06', C, 10]]],

  'YES Bank / RBL (Running Balance)': [page([
    [[40, 'Statement of account: 01/12/2026 to 31/12/2026'], [400, 'Opening Balance: 1,000.00']],
    [[40, 'Transaction Date'], [120, 'Value Date'], [190, 'Description'], [430, 'Withdrawals', R], [500, 'Deposits', R], [585, 'Running Balance', R]],
    [[40, '02/12/2026'], [120, '02/12/2026'], [190, 'UPI/CORNER DAIRY'], [430, '75.50', R], [500, '0.00', R], [585, '924.50', R]],
    [[40, '02/12/2026'], [120, '02/12/2026'], [190, 'INT PD'], [430, '0.00', R], [500, '4.00', R], [585, '928.50', R]],
  ]), [['2026-12-02', D, 75.5], ['2026-12-02', C, 4]]],

  'HDFC account (Closing Balance column, wrapped narration)': [page([
    [[40, 'Statement of account'], [300, 'From : 01/12/2026 To : 31/12/2026']],
    [[40, 'Date'], [90, 'Narration'], [300, 'Chq./Ref.No.'], [390, 'Value Dt'], [470, 'Withdrawal Amt.', R], [530, 'Deposit Amt.', R], [595, 'Closing Balance', R]],
    [[40, '03/12/26'], [90, 'UPI-GREEN LEAF CAFE-Q123@YBL-YESB0YBLUPI'], [300, '0000633700000011'], [390, '03/12/26'], [470, '415.00', R], [595, '9,585.00', R]],
    [[90, '-633700000011-UPI']],
    [[40, '04/12/26'], [90, 'NWD-512345XXXXXX1234-S1ANDL23-DELHI'], [300, '0000000000001234'], [390, '04/12/26'], [470, '500.00', R], [595, '9,085.00', R]],
    [[40, '05/12/26'], [90, 'ACH C- BLUE RIVER LTD-DIVIDEND'], [300, '0000000000004321'], [390, '05/12/26'], [530, '12.00', R], [595, '9,097.00', R]],
    [[40, 'STATEMENT SUMMARY :-']],
    [[40, 'Opening Balance'], [150, 'Dr Count'], [220, 'Cr Count'], [300, 'Debits'], [380, 'Credits'], [470, 'Closing Bal']],
    [[40, '10,000.00'], [150, '2'], [220, '1'], [300, '915.00'], [380, '12.00'], [470, '9,097.00']],
  ]), [['2026-12-03', D, 415], ['2026-12-04', D, 500], ['2026-12-05', C, 12]]],

  'newest first': [page([
    [[40, 'Account Statement 01/12/2026 to 31/12/2026']],
    [[40, '09/12/2026'], [120, 'UPI/CR/MEERA'], [460, '500.00', R], [560, '1,414.00', R]],
    [[40, '05/12/2026'], [120, 'UPI/METRO CARD'], [460, '100.00', R], [560, '914.00', R]],
    [[40, '02/12/2026'], [120, 'UPI/DR/RAVI TEA'], [460, '86.00', R], [560, '1,014.00', R]],
  ]), [['2026-12-02', D, 86], ['2026-12-05', D, 100], ['2026-12-09', C, 500]]],
};
for (const [name, [items, want]] of Object.entries(LAYOUTS)) test(`reads: ${name}`, () => {
  const got = readRows(items);
  assert.deepEqual(got.rows.map(brief).sort(), want.map((w) => [...w]).sort(), linesFromItems(items).join('\n'));
});

// The same statements the way different PDF makers write them
const pieces = (re) => (it) => { const cw = it.w / it.str.length; return [...it.str.matchAll(re)].map((m) => ({ ...it, str: m[0], x: it.x + m.index * cw, w: m[0].length * cw })); };
const turned = (dx, place) => (items) => [...new Set(items.map((i) => i.page))].flatMap((p) => upright(items.filter((i) => i.page === p).map((i) => ({ str: i.str, width: i.w, transform: [0, dx, -dx, 0, ...place(i)] })), p));
const MADE = {
  'every word on its own': (items) => items.flatMap(pieces(/\S+/g)),
  'every letter on its own': (items) => items.flatMap(pieces(/\S/g)),
  'cells of a row not quite level': (items) => items.map((i, k) => ({ ...i, y: i.y + (k % 3) * 2 })),
  'no widths given': (items) => [...new Set(items.map((i) => i.page))].flatMap((p) => upright(items.filter((i) => i.page === p).map((i) => ({ str: i.str, transform: [9.2, 0, 0, 9.2, i.x, i.y] })), p)),
  'a page turned one way': turned(9, (i) => [800 - i.y, i.x]),
  'a page turned the other way': turned(-9, (i) => [i.y, 800 - i.x]),
};
for (const [how, make] of Object.entries(MADE)) test(`reads every layout with ${how}`, () => {
  for (const [name, [items, want]] of Object.entries(LAYOUTS)) assert.deepEqual(readRows(make(items)).rows.map(brief).sort(), want.map((w) => [...w]).sort(), name);
});

const CARDS = Object.keys(LAYOUTS).filter((n) => / card /.test(` ${n} `) || /Card |Express/.test(n));
test('an account statement that also advertises a card is still read by its balance', () => {
  // These words alone make a PDF look like a credit card's; its balances must not become amounts
  const advert = (page) => [{ str: 'Credit Card Statement: Total Amount Due 0.00 Minimum Amount Due 0.00 Credit Limit 50,000.00', x: 40, y: 20, w: 400, page }];
  for (const [name, [items, want]] of Object.entries(LAYOUTS)) {
    if (CARDS.includes(name)) continue;
    for (const card of [true, false]) assert.deepEqual(readRows([...items, ...advert(1)], { card }).rows.map(brief).sort(), want.map((w) => [...w]).sort(), name);
  }
});

test('a card statement that mentions a balance, or doesn’t say it is a card’s, is read as the email called it', () => {
  assert.ok(CARDS.length >= 5, String(CARDS));
  for (const name of CARDS) {
    const [items, want] = LAYOUTS[name];
    const plain = items.filter((i) => !/credit limit|credit card|total .*due|minimum/i.test(i.str));
    const more = [{ str: 'Opening Balance 1,000.00', x: 40, y: 20, w: 120, page: 1 }];
    for (const v of [[...items, ...more], [...plain, ...more]]) assert.deepEqual(readRows(v, { card: true }).rows.map(brief).sort(), want.map((w) => [...w]).sort(), name);
  }
});

test('a month with nothing in it is read, not "couldn’t read"', () => {
  for (const words of ['There are no transactions during this period', 'No transactions found for the selected period', 'You did not have any transactions in this statement period']) {
    const got = readRows(page([[[40, 'Statement of account 01/12/2026 to 31/12/2026']], [[40, words]], [[40, 'Closing balance 500.00']]]));
    assert.deepEqual([got.rows, got.empty], [[], true], words);
  }
  const same = readRows(page([[[40, 'Savings account statement 01/12/2026 to 31/12/2026']], [[40, 'Opening Balance'], [200, '500.00']], [[40, 'Closing Balance'], [200, '500.00']], [[40, 'IFSC ABCD0001234']]]));
  assert.equal(same.empty, true);
});

test('an SBI e-statement with only summaries says that, and claims nothing about the month', () => {
  const sbi = (one, two, more = []) => readRows([...page([
    [[40, 'Welcome Mr. Some Person'], [400, 'As on 30-11-26']], [[40, 'Balance'], [200, 'Summary Rs.1234.5'], [400, 'Transaction']],
    [[40, 'TRANSACTION OVERVIEW*']], [[40, 'SAVING ACCOUNT'], [200, 'INR'], [300, one], [380, two], [460, '1,234.50']], [[40, 'Total INR: Rs. 1,234.50']],
  ]), ...page([[[40, 'As on 30-11-26']], [[40, 'Account Number'], [200, 'Account Status'], [400, 'Current Balance']], [[40, 'XXXXXXX0001'], [200, 'INR'], [300, '1,234.50'], [380, '0.00'], [440, '0.00'], [520, '1,234.50']], ...more], 2)]);
  for (const [one, two] of [['0', '0'], ['1', '0'], ['500.00', '0']]) {
    const got = sbi(one, two);
    assert.deepEqual([got.rows, got.empty, got.bare], [[], false, true], `${one} ${two}`);
  }
  // The form that failed, line by line as the log showed it, with its headings and its notes
  const nav = [[[400, 'As on 30-11-26']], [[40, 'BALANCE']], [[40, 'SUMMARY'], [200, 'Rs.1234.5'], [400, 'TRANSACTION']], [[400, 'DETAILS']]];
  const form = (extra = []) => readRows([...page([...nav,
    [[40, 'Never share your debit/credit card number, CVV or PIN with anyone']], [[200, 'Deposit'], [260, 'Lien'], [320, 'Hold'], [460, 'Available Balance']],
    [[40, 'TRANSACTION OVERVIEW*']], [[40, 'SAVING ACCOUNT'], [200, 'INR'], [260, '1'], [320, '0'], [460, '1,234.50']], [[40, 'Total INR: Rs. 1,234.50']],
    [[40, '*Every deposit is insured by the credit guarantee body up to a sum of Rs. 5 lakh for the amount held']], [[40, 'November 2026']], [[40, '1800-425-3800 is toll free']]]),
  ...page([...nav, [[40, 'Your Account Number'], [200, 'Account Status'], [400, 'Current Balance']], [[40, 'Mode of Holding'], [200, 'Lien Amount'], [300, 'MOD** Balance'], [400, 'Available Balance']],
    [[40, 'XXXXXXX0001'], [150, 'Regular'], [200, 'INR'], [260, '1,234.50'], [320, '0'], [400, '0.00'], [460, '1,234.50']], [[40, '**Multi Option Deposit']]], 2),
  ...page([...nav, [[40, 'Available Balance'], [460, '1,234.50']], [[40, 'Multi-Option Deposit Balance'], [460, '0.00']], ...extra], 3)]);
  assert.deepEqual([form().rows, form().empty, form().bare], [[], false, true]);
  // Any sign of a list, even one that can't be read, is not "only a summary"
  assert.equal(sbi('1', '0', [[[40, 'Date'], [110, 'Transaction Reference'], [430, 'Credit'], [500, 'Debit'], [580, 'Balance']]]).bare, false);
  assert.equal(sbi('1', '0', [[[40, '04-11-26'], [110, 'DEP TFR SOMETHING'], [430, '77.00']]]).bare, false);
});

test('a leaflet sent with the statement isn’t one', () => {
  const got = readRows(page([[[40, 'Most Important Terms and Conditions']], [[40, 'Finance charges are 3.50% a month from 01/12/2026. Late fee 500.00']]]));
  assert.deepEqual([got.rows.length, got.empty], [0, false]);
});
