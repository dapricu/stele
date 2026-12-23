// Copy buttons, and the ledger you can try to falsify. No tracking, no requests.
{
  for (const box of document.querySelectorAll('.copy')) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = 'Copy';
    b.setAttribute('aria-label', 'Copy: ' + box.textContent.trim());
    b.onclick = async () => {
      try {
        await navigator.clipboard.writeText(box.querySelector('code').textContent);
        b.textContent = 'Copied';
      } catch {
        b.textContent = 'Select it';
      }
      setTimeout(() => (b.textContent = 'Copy'), 1600);
    };
    box.append(b);
  }

  const days = [['Mon 4 Jan', '2027-01-04', '1,240.50'], ['Tue 5 Jan', '2027-01-05', '980.00'], ['Wed 6 Jan', '2027-01-06', '1,415.25'], ['Thu 7 Jan', '2027-01-07', '1,102.80'], ['Fri 8 Jan', '2027-01-08', '2,036.40']];
  const $ = (id) => document.getElementById(id);
  const enc = new TextEncoder();
  const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  const u64 = (n) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(n));
    return b;
  };
  const sha = async (...parts) => new Uint8Array(await crypto.subtle.digest('SHA-512', await new Blob(parts).arrayBuffer()));
  // Fixed here so that the page always shows the same figures; Stele draws them at random.
  const id = new Uint8Array(32).fill(7);
  const salt = (i) => new Uint8Array(32).fill(i + 1);

  /** The real rule: SHA-512("stele-log" + id + salt + previous root + seq + size + SHA-512(file so far)). */
  const roots = async (values) => {
    let text = 'date,sales\n';
    let previous = new Uint8Array(64);
    const out = [];
    for (let i = 0; i < values.length; i++) {
      text += `${days[i][1]},${values[i].replace(/,/g, '')}\n`;
      const bytes = enc.encode(text);
      previous = await sha(enc.encode('stele-log'), id, salt(i), previous, u64(i + 1), u64(bytes.length), await sha(bytes));
      out.push(hex(previous));
    }
    return out;
  };

  /** Two spans: the second is left out on small screens. */
  const split = (text, at) => [text.slice(0, at), text.slice(at)].map((t, i) => Object.assign(document.createElement('span'), { textContent: t, className: i ? 'wide' : '' }));

  const inputs = days.map(([label, , value], i) => {
    const tr = $('rows').insertRow();
    tr.insertCell().append(...split(label, 5));
    const input = Object.assign(document.createElement('input'), { id: 'sale-' + i, value, inputMode: 'decimal', autocomplete: 'off', maxLength: 12 });
    input.setAttribute('aria-label', 'Sales on ' + label);
    tr.insertCell().append(input);
    for (const c of ['then', 'now']) {
      const code = document.createElement('code');
      code.className = c;
      tr.insertCell().append(code);
    }
    return input;
  });

  let covered = false;
  let turn = 0;
  const original = days.map((d) => d[2]);
  const draw = async () => {
    const mine = ++turn;
    const values = inputs.map((x) => x.value.trim());
    const [signed, now] = await Promise.all([roots(original), roots(values)]);
    if (mine !== turn) return; // a newer edit is on its way
    const first = now.findIndex((r, i) => r !== signed[i]);
    [...$('rows').rows].forEach((tr, i) => {
      tr.className = first === -1 || i < first ? '' : i === first ? 'off' : 'after';
      tr.querySelector('.then').replaceChildren(...split(signed[i].slice(0, 10), 6));
      tr.querySelector('.now').replaceChildren(...split(now[i].slice(0, 10), 6));
    });
    const ok = first === -1;
    if (ok) covered = false;
    $('verdict').classList.toggle('no', !ok);
    $('state').textContent = ok ? 'VALID' : covered ? 'INVALID' : 'CHANGED';
    $('why').textContent = ok
      ? 'All 5 anchors are as they were signed.'
      : covered
        ? `The log file now agrees with the edited ledger, but not with anchor ${first + 1} on Algorand. That one was signed on ${days[first][1]} and cannot be rewritten.`
        : `What anchor ${first + 1} signed on ${days[first][1]} is different now, around line ${first + 2}.${first > 0 ? ` Everything up to anchor ${first} is unchanged.` : ''}`;
    $('cover').disabled = ok || covered;
    $('reset').disabled = ok;
  };
  for (const x of inputs) {
    x.oninput = () => {
      covered = false;
      draw();
    };
  }
  $('cover').onclick = () => {
    covered = true;
    draw();
  };
  $('reset').onclick = () => {
    inputs.forEach((x, i) => (x.value = original[i]));
    draw();
  };
  if (globalThis.crypto?.subtle) draw();
  else document.querySelector('.demo').hidden = true;
}
