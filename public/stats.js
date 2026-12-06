// Tooltips for the /admin/ charts (admin.js): on hover or tap, and with the
// arrow keys once a chart has focus.
for (const plot of document.querySelectorAll('.chart-plot')) {
  const days = [...plot.querySelectorAll('.chart-day')];
  const tip = plot.querySelector('.chart-tip');
  let active = -1;

  const show = (index) => {
    days[active]?.classList.remove('is-active');
    active = index;
    const day = days[index];
    day.classList.add('is-active');

    const [title, ...lines] = day.dataset.tip.split('\n');
    const heading = document.createElement('strong');
    heading.textContent = title;
    tip.replaceChildren(heading, ...lines.map((line) => Object.assign(document.createElement('div'), { textContent: line })));
    tip.hidden = false;

    // Beside the day rather than over it, flipping left near the right edge.
    const plotBox = plot.getBoundingClientRect();
    const dayBox = day.getBoundingClientRect();
    const right = dayBox.right - plotBox.left + 8;
    const left = right + tip.offsetWidth <= plotBox.width ? right : dayBox.left - plotBox.left - 8 - tip.offsetWidth;
    tip.style.transform = `translateX(${Math.max(left, 0)}px)`;
  };

  const hide = () => {
    days[active]?.classList.remove('is-active');
    tip.hidden = true;
  };

  plot.addEventListener('pointerover', (event) => {
    const day = event.target.closest('.chart-day');
    if (day && (day !== days[active] || tip.hidden)) show(days.indexOf(day));
  });
  // A lifted finger counts as leaving; keep a tapped day's tooltip up instead.
  plot.addEventListener('pointerleave', (event) => {
    if (event.pointerType !== 'touch') hide();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!plot.contains(event.target)) hide();
  });

  plot.addEventListener('focus', () => show(active === -1 ? days.length - 1 : active));
  plot.addEventListener('blur', hide);
  plot.addEventListener('keydown', (event) => {
    const next = { ArrowLeft: active - 1, ArrowRight: active + 1, Home: 0, End: days.length - 1 }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      show(Math.min(Math.max(next, 0), days.length - 1));
    } else if (event.key === 'Escape') {
      hide();
    }
  });
}
