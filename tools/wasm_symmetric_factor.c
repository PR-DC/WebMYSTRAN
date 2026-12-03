#include <float.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "metis.h"
#include "qdldl.h"

typedef struct {
    int *permutation;
    int *pointers;
    int *rows;
    double *values;
    double *diagonal_inverse;
    double *rhs;
} SymmetricFactor;

static void destroy_factor(SymmetricFactor *factor)
{
    free(factor->permutation);
    free(factor->pointers);
    free(factor->rows);
    free(factor->values);
    free(factor->diagonal_inverse);
    free(factor->rhs);
    free(factor);
}

static int entry_index(const int *rows, int begin, int end, int row)
{
    while (begin < end) {
        int middle = begin + (end - begin) / 2;
        if (rows[middle] < row) begin = middle + 1;
        else end = middle;
    }
    return begin;
}

static SymmetricFactor *factor_positive_definite(int n, int nnz,
                                                  const int *ap, const int *ai,
                                                  const double *ax)
{
    if (nnz < n || (size_t)nnz > SIZE_MAX / sizeof(int)) return NULL;
    SymmetricFactor *factor = calloc(1, sizeof(*factor));
    if (!factor) return NULL;

    int *pointers = malloc(((size_t)n + 1) * sizeof(int));
    int *rows = malloc((size_t)nnz * sizeof(int));
    int *inverse = malloc((size_t)n * sizeof(int));
    int *work = NULL;
    int *counts = NULL;
    int *tree = NULL;
    QDLDL_bool *marked = NULL;
    double *values = NULL;
    double *diagonal = calloc((size_t)n, sizeof(double));
    double *numeric_work = NULL;
    const char *stage = "input validation";
    int succeeded = 0;
    factor->permutation = malloc((size_t)n * sizeof(int));
    if (!pointers || !rows || !inverse || !diagonal || !factor->permutation) goto cleanup;

    /* Check the CSC indices before looking up transposed entries. */
    if (ap[0] != 1 || ap[n] - 1 != nnz) goto cleanup;
    for (int c = 0; c < n; ++c) {
        if (ap[c] >= ap[c + 1] || ap[c + 1] - 1 > nnz) goto cleanup;
        int last = 0;
        for (int k = ap[c] - 1; k < ap[c + 1] - 1; ++k) {
            if (ai[k] <= last || ai[k] > n || !isfinite(ax[k])) goto cleanup;
            if (ai[k] == c + 1) diagonal[c] = ax[k];
            last = ai[k];
        }
        if (diagonal[c] <= 0.0) goto cleanup;
    }

    int count = 0;
    for (int c = 0; c < n; ++c) {
        pointers[c] = count;
        for (int k = ap[c] - 1; k < ap[c + 1] - 1; ++k) {
            int r = ai[k] - 1;
            if (r != c && ax[k] != 0.0) {
                int end = ap[r + 1] - 1;
                int other = entry_index(ai, ap[r] - 1, end, c + 1);
                double tolerance = 64.0 * DBL_EPSILON * fmax(diagonal[r], diagonal[c]);
                if (other == end || ai[other] != c + 1 || ax[other] == 0.0 ||
                    fabs(ax[k] - ax[other]) > tolerance) {
                    goto cleanup;
                }
                rows[count++] = r;
            }
        }
    }
    pointers[n] = count;
    stage = "METIS ordering";
    if (METIS_NodeND(&n, pointers, rows, NULL, NULL, inverse, factor->permutation)
        != METIS_OK) goto cleanup;

    /* Form the permuted upper triangle, omitting explicit off-diagonal zeros. */
    stage = "symbolic factorization";
    count = 0;
    for (int new_c = 0; new_c < n; ++new_c) {
        int c = inverse[new_c];
        pointers[new_c] = count;
        for (int k = ap[c] - 1; k < ap[c + 1] - 1; ++k) {
            int new_r = factor->permutation[ai[k] - 1];
            if (new_r <= new_c && ax[k] != 0.0) rows[count++] = new_r;
        }
    }
    pointers[n] = count;
    if ((size_t)count > SIZE_MAX / sizeof(double)) goto cleanup;
    values = malloc((size_t)count * sizeof(double));
    if (!values) goto cleanup;
    count = 0;
    for (int new_c = 0; new_c < n; ++new_c) {
        int c = inverse[new_c];
        for (int k = ap[c] - 1; k < ap[c + 1] - 1; ++k) {
            if (factor->permutation[ai[k] - 1] <= new_c && ax[k] != 0.0) {
                values[count++] = ax[k];
            }
        }
    }
    free(inverse);
    inverse = NULL;

    work = malloc(3 * (size_t)n * sizeof(int));
    counts = malloc((size_t)n * sizeof(int));
    tree = malloc((size_t)n * sizeof(int));
    if (!work || !counts || !tree) goto cleanup;
    int factor_nnz = QDLDL_etree(n, pointers, rows, work, counts, tree);
    if (factor_nnz < 0 || (size_t)factor_nnz >= SIZE_MAX / sizeof(double)) goto cleanup;
    printf("Sparse LDL symbolic factor: %d off-diagonal entries\n", factor_nnz);

    stage = "numeric factor allocation";
    factor->pointers = malloc(((size_t)n + 1) * sizeof(int));
    factor->rows = malloc(((size_t)factor_nnz + 1) * sizeof(int));
    factor->values = malloc(((size_t)factor_nnz + 1) * sizeof(double));
    factor->diagonal_inverse = malloc((size_t)n * sizeof(double));
    factor->rhs = malloc((size_t)n * sizeof(double));
    numeric_work = malloc((size_t)n * sizeof(double));
    marked = malloc((size_t)n * sizeof(*marked));
    if (!factor->pointers || !factor->rows || !factor->values ||
        !factor->diagonal_inverse || !factor->rhs || !diagonal ||
        !numeric_work || !marked) goto cleanup;

    stage = "positive-definite factorization";
    succeeded = QDLDL_factor(n, pointers, rows, values,
                             factor->pointers, factor->rows, factor->values,
                             diagonal, factor->diagonal_inverse, counts, tree,
                             marked, work, numeric_work) == n;
    if (succeeded) {
        for (int i = 0; i < n; ++i) {
            if (!isfinite(factor->diagonal_inverse[i])) {
                succeeded = 0;
                break;
            }
        }
    }
    if (succeeded) printf("Sparse LDL factorization: %d off-diagonal entries\n", factor_nnz);

cleanup:
    free(pointers);
    free(rows);
    free(inverse);
    free(work);
    free(counts);
    free(tree);
    free(marked);
    free(values);
    free(diagonal);
    free(numeric_work);
    if (!succeeded) {
        printf("Sparse LDL fell back to SuperLU during %s\n", stage);
        destroy_factor(factor);
        return NULL;
    }
    return factor;
}

/* Return zero to keep the SuperLU path for unsupported matrices. */
int webmystran_symmetric_factor(int operation, int n, int nnz, int nrhs,
                               const int *ap, const int *ai, const double *ax,
                               double *b, int ldb, long long *handle, int *info)
{
    if (operation == 1) {
        if (n < 100000) return 0;
        SymmetricFactor *factor = factor_positive_definite(n, nnz, ap, ai, ax);
        if (!factor) return 0;
        *handle = -(long long)(uintptr_t)factor;
    } else {
        if (*handle >= 0) return 0;
        SymmetricFactor *factor = (SymmetricFactor *)(uintptr_t)(-*handle);
        if (operation == 2) {
            for (int j = 0; j < nrhs; ++j) {
                double *column = b + (size_t)j * ldb;
                for (int i = 0; i < n; ++i) factor->rhs[factor->permutation[i]] = column[i];
                QDLDL_solve(n, factor->pointers, factor->rows, factor->values,
                            factor->diagonal_inverse, factor->rhs);
                for (int i = 0; i < n; ++i) column[i] = factor->rhs[factor->permutation[i]];
            }
        } else if (operation == 3) {
            destroy_factor(factor);
            *handle = 0;
        } else {
            return 0;
        }
    }
    *info = 0;
    return 1;
}
