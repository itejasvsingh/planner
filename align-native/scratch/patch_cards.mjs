import fs from 'fs';

const file = 'src/components/finance/CardsAccounts.tsx';
let code = fs.readFileSync(file, 'utf8');

code = code.replace(
  /const acc = accs\.find\(a => a\.last4 === item\.cardLast4\);/g,
  "const acc = accs.find(a => (a.last4 || a.bankName || a.name) === item.cardLast4);"
);

code = code.replace(
  /const crd = crds\.find\(c => c\.last4 === item\.cardLast4\);/g,
  "const crd = crds.find(c => (c.last4 || c.issuerName || c.name) === item.cardLast4);"
);

fs.writeFileSync(file, code);
