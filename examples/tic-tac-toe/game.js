const lines = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
]
const cells = Array.from(document.querySelectorAll('.cell'))
const status = document.querySelector('.status')
let board = Array(9).fill('')
let turn = 'X'

const isWinner = (player) => lines.some((line) => line.every((index) => board[index] === player))

const render = () => {
  for (const [index, cell] of cells.entries()) {
    cell.textContent = board[index]
  }
  if (isWinner('X')) {
    status.textContent = 'X wins'
  } else if (isWinner('O')) {
    status.textContent = 'O wins'
  } else if (board.every(Boolean)) {
    status.textContent = 'Draw'
  } else {
    status.textContent = `${turn} to move`
  }
}

const play = (index) => {
  if (board[index] || isWinner('X') || isWinner('O')) {
    return
  }
  board[index] = turn
  turn = turn === 'X' ? 'O' : 'X'
  render()
}

for (const [index, cell] of cells.entries()) {
  cell.addEventListener('click', () => play(index))
}
document.querySelector('.reset').addEventListener('click', () => {
  board = Array(9).fill('')
  turn = 'X'
  render()
})
render()
