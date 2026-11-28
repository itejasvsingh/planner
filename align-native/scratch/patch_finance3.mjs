import fs from 'fs';

const file = 'src/app/(tabs)/finance.tsx';
let code = fs.readFileSync(file, 'utf8');

code = code.replace(
  "import CardsAccounts, { FinancialHealthCard } from '@/components/finance/CardsAccounts';",
  "import CardsAccounts from '@/components/finance/CardsAccounts';"
);

code = code.replace(
  /<FinancialHealthCard phone={phone} items={items} \/>\n/g,
  ""
);
code = code.replace(
  /                    <FinancialHealthCard phone={phone} items={items} \/>/g,
  ""
);

fs.writeFileSync(file, code);
