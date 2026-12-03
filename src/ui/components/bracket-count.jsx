// Счётчик «[ 12 ]» рядом с подписью — строкой сразу после неё, светлее и
// мельче (верхний индекс <sup> обрезался в пункте меню). Пробелы внутри
// скобок — неразрывные, чтобы «[» и «]» не отрывались от числа на переносе.
export default function BracketCount({ value, class: extraClass = "" }) {
	return <span class={"bracket-count" + (extraClass ? " " + extraClass : "")}>[&nbsp;{value}&nbsp;]</span>;
}
