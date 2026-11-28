import fs from 'fs';

const file = 'src/components/TransactionSheet.tsx';
let code = fs.readFileSync(file, 'utf8');

const regex = /\/\/ Your cards with known last digits.*?const \[splitDraft/s;

const replacement = `    // Payment methods: cards and accounts
    const cardChoices = [
        ...(cardData?.cards || []).filter(k => (!k.hidden || k.last4 === item?.cardLast4)),
        ...(cardData?.accounts || []),
    ]
        .filter((k, i, all) => {
            const id = k.last4 || k.issuerName || k.bankName || k.name;
            return id && all.findIndex(x => (x.last4 || x.issuerName || x.bankName || x.name) === id) === i;
        })
        .map(k => ({
            key: k.key || k.id,
            label: k.last4 ? \`\${k.issuerName || k.bankName || k.name || 'Card'} ••\${k.last4}\` : (k.issuerName || k.bankName || k.name || 'Card'),
            last4: k.last4 || k.issuerName || k.bankName || k.name || null,
        }));
    const [splitDraft`;

code = code.replace(regex, replacement);

const paidWithRegex = /\{\/\* Paid with a credit card: counts toward that card's outstanding \*\/\}/g;
code = code.replace(paidWithRegex, "{/* Paid with a card or account */}");

fs.writeFileSync(file, code);
