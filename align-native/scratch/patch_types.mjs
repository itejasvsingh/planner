import fs from 'fs';

// Patch CardsAccounts
let cardsCode = fs.readFileSync('src/components/finance/CardsAccounts.tsx', 'utf8');
cardsCode = cardsCode.replace(
  /const acc = accs\.find\(a => \(a\.last4 \|\| a\.bankName \|\| a\.name\) === item\.cardLast4\);/g,
  "const acc = accs.find((a: any) => (a.last4 || a.bankName || a.name) === item.cardLast4);"
);
cardsCode = cardsCode.replace(
  /const crd = crds\.find\(c => \(c\.last4 \|\| c\.issuerName \|\| c\.name\) === item\.cardLast4\);/g,
  "const crd = crds.find((c: any) => (c.last4 || c.issuerName || c.name) === item.cardLast4);"
);
fs.writeFileSync('src/components/finance/CardsAccounts.tsx', cardsCode);

// Patch TransactionSheet
let txCode = fs.readFileSync('src/components/TransactionSheet.tsx', 'utf8');
txCode = txCode.replace(
  /\.filter\(\(k, i, all\) => \{/g,
  ".filter((k: any, i: number, all: any[]) => {"
);
txCode = txCode.replace(
  /\.map\(k => \(\{/g,
  ".map((k: any) => ({"
);
txCode = txCode.replace(
  /x => \(x\.last4/g,
  "(x: any) => (x.last4"
);
fs.writeFileSync('src/components/TransactionSheet.tsx', txCode);

