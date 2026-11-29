// Бейдж-счётчик. count — число или сигнал. С сигналом значение читает только этот маленький
// компонент: при изменении счётчика перерисовывается бейдж, а не весь экран или меню вокруг.
// Ноль и пустое значение не рисуются.
export default function CountBadge({ count, class: className = "badge" }) {
	const value = count != null && typeof count === "object" && "value" in count ? count.value : count;
	if (!(value > 0)) return null;
	return <span class={className}>{value}</span>;
}
