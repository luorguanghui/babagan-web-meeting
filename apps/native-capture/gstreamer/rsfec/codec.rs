// SPDX-License-Identifier: MPL-2.0

pub(crate) const MAX_DATA_SYMBOLS: usize = 12;
pub(crate) const MAX_REPAIR_SYMBOLS: usize = 4;

// GF(256), using the primitive polynomial x^8 + x^4 + x^3 + x^2 + 1.
const fn multiplication_table() -> [[u8; 256]; 256] {
    let mut table = [[0; 256]; 256];
    let mut a = 1;
    while a < 256 {
        let mut b = 1;
        while b < 256 {
            let lower = table[a][b >> 1];
            let doubled = (lower << 1) ^ (if lower & 0x80 != 0 { 0x1d } else { 0 });
            table[a][b] = if b & 1 != 0 { doubled ^ a as u8 } else { doubled };
            b += 1;
        }
        a += 1;
    }
    table
}

static PRODUCT: [[u8; 256]; 256] = multiplication_table();

fn inverse(value: u8) -> u8 {
    debug_assert_ne!(value, 0);
    let mut result = 1;
    let mut power = value;
    // The multiplicative group of nonzero elements has order 255.
    for bit in 0..8 {
        if 254 & (1 << bit) != 0 {
            result = PRODUCT[result as usize][power as usize];
        }
        power = PRODUCT[power as usize][power as usize];
    }
    result
}

fn coefficient(row: usize, column: usize) -> u8 {
    // Disjoint Cauchy coordinates make any square submatrix invertible.
    inverse((0x80 + row as u8) ^ column as u8)
}

fn add_scaled(destination: &mut [u8], source: &[u8], factor: u8) {
    let table = &PRODUCT[factor as usize];
    for (output, &input) in destination.iter_mut().zip(source) {
        *output ^= table[input as usize];
    }
}

pub(crate) fn encode(data: &[Vec<u8>], row: usize) -> Vec<u8> {
    debug_assert!(data.len() <= MAX_DATA_SYMBOLS && row < MAX_REPAIR_SYMBOLS);
    let mut parity = vec![0; data.iter().map(Vec::len).max().unwrap_or(0)];
    for (column, symbol) in data.iter().enumerate() {
        add_scaled(&mut parity, symbol, coefficient(row, column));
    }
    parity
}

pub(crate) fn repair(data: &mut [Option<Vec<u8>>], rows: &[(usize, &[u8])]) -> bool {
    let missing: Vec<_> = data
        .iter()
        .enumerate()
        .filter_map(|(index, symbol)| symbol.is_none().then_some(index))
        .collect();
    let n = missing.len();
    if n == 0 {
        return true;
    }
    if n > MAX_REPAIR_SYMBOLS || data.len() > MAX_DATA_SYMBOLS || rows.len() < n {
        return false;
    }

    let width = rows[0].1.len();
    let mut seen = 0u8;
    let mut matrix = [[0u8; MAX_REPAIR_SYMBOLS]; MAX_REPAIR_SYMBOLS];
    let mut values = Vec::with_capacity(n);
    for (i, &(row, parity)) in rows.iter().take(n).enumerate() {
        if row >= MAX_REPAIR_SYMBOLS || parity.len() != width || seen & (1 << row) != 0 {
            return false;
        }
        seen |= 1 << row;
        let mut remaining = parity.to_vec();
        for (column, symbol) in data.iter().enumerate() {
            if let Some(symbol) = symbol {
                if symbol.len() > width {
                    return false;
                }
                add_scaled(&mut remaining, symbol, coefficient(row, column));
            }
        }
        for (slot, &column) in missing.iter().enumerate() {
            matrix[i][slot] = coefficient(row, column);
        }
        values.push(remaining);
    }

    // Eliminate the small matrix and apply the same operations to the symbols.
    for pivot in 0..n {
        let Some(nonzero) = (pivot..n).find(|&row| matrix[row][pivot] != 0) else {
            return false;
        };
        matrix.swap(pivot, nonzero);
        values.swap(pivot, nonzero);
        let scale = &PRODUCT[inverse(matrix[pivot][pivot]) as usize];
        for value in &mut matrix[pivot][pivot..n] {
            *value = scale[*value as usize];
        }
        for byte in &mut values[pivot] {
            *byte = scale[*byte as usize];
        }
        let source_coefficients = matrix[pivot];
        let (earlier, pivot_and_later) = values.split_at_mut(pivot);
        let (source, later) = pivot_and_later.split_first_mut().unwrap();
        for (row, destination) in earlier.iter_mut().enumerate().chain(
            later.iter_mut().enumerate().map(|(i, value)| (pivot + 1 + i, value)),
        ) {
            let factor = matrix[row][pivot];
            add_scaled(&mut matrix[row][pivot..n], &source_coefficients[pivot..n], factor);
            add_scaled(destination, source, factor);
        }
    }
    for (index, bytes) in missing.into_iter().zip(values) {
        data[index] = Some(bytes);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repairs_any_three_erased_symbols_with_nonconsecutive_parity_rows() {
        let original: Vec<_> = (0..MAX_DATA_SYMBOLS)
            .map(|index| (0..32).map(|byte| (index * 19 + byte * 11) as u8).collect())
            .collect();
        let parity: Vec<_> = (0..MAX_REPAIR_SYMBOLS)
            .map(|row| encode(&original, row))
            .collect();
        let rows = [(3, parity[3].as_slice()), (0, parity[0].as_slice()), (2, parity[2].as_slice())];
        for first in 0..original.len() {
            for second in first + 1..original.len() {
                for third in second + 1..original.len() {
                    let mut data: Vec<_> = original.iter().cloned().map(Some).collect();
                    for erased in [first, second, third] {
                        data[erased] = None;
                    }
                    assert!(repair(&mut data, &rows));
                    assert_eq!(data.into_iter().map(Option::unwrap).collect::<Vec<_>>(), original);
                }
            }
        }
    }

    #[test]
    fn zero_padding_protects_unequal_symbol_lengths() {
        let original = vec![vec![0, 1, 11], vec![128, 4, 21, 22, 23, 24], vec![0, 2, 31, 32]];
        let parity = encode(&original, 1);
        let mut data = original.iter().cloned().map(Some).collect::<Vec<_>>();
        data[0] = None;
        assert!(repair(&mut data, &[(1, &parity)]));
        assert_eq!(data[0], Some(vec![0, 1, 11, 0, 0, 0]));
        assert_eq!(data[1], Some(original[1].clone()));
    }

    #[test]
    fn incomplete_or_duplicate_repair_rows_do_not_modify_inputs() {
        let mut data = vec![None, Some(vec![1, 2, 3]), None];
        let original = data.clone();
        assert!(!repair(&mut data, &[(0, &[4, 5, 6]), (0, &[4, 5, 6])]));
        assert_eq!(data, original);
    }
}
