      SUBROUTINE APPLY_GRID_NORMAL_ROTATION
      REAL(DOUBLE) :: NORMAL(3), CORRECTION(6), SPIN_X(ELGP), SPIN_Y(ELGP)
      REAL(DOUBLE) :: WARP_SPIN_X, WARP_SPIN_Y
      LOGICAL :: VALID_SPIN
      INTEGER(LONG) :: GRID_POINT, NODE, ROW, COL, GRID, COMPONENT

      DO GRID_POINT=1,ELGP
         GRID = BGRID(GRID_POINT)
         DO COMPONENT=1,3
            NORMAL(COMPONENT) = TE(COMPONENT,1)*GRID_SNORM(GRID,1) + TE(COMPONENT,2)*GRID_SNORM(GRID,2) + &
                                TE(COMPONENT,3)*GRID_SNORM(GRID,3)
         ENDDO
         IF (ABS(NORMAL(3)) <= 0.9396926207859084D0) CYCLE
         IF (NORMAL(1) == ZERO .AND. NORMAL(2) == ZERO) CYCLE
         CALL WEB_SHELL_SPIN_COEFFICIENTS(ELGP, GRID_POINT, XEL(1,1), XEL(1,2), SPIN_X, SPIN_Y, VALID_SPIN)
         IF (.NOT. VALID_SPIN) CYCLE
         ROW = 6*(GRID_POINT-1)
         CORRECTION = (NORMAL(1)*E(ROW+1:ROW+6,ROW+4) + NORMAL(2)*E(ROW+1:ROW+6,ROW+5))/NORMAL(3)
! Remove the component of the relative drilling rotation along the local bending axes.
! The in-plane spin terms keep a rigid rotation from generating artificial bending strain.
         E(ROW+1:ROW+6,ROW+6) = E(ROW+1:ROW+6,ROW+6) - CORRECTION
         IF (ELGP == 4 .AND. HBAR /= ZERO) THEN
! Corners 2 and 4 stand 2*HBAR above corner 1 along the element normal.
! Remove the spin that their height gradient induces under a rigid tilt.
            WARP_SPIN_X = TWO*HBAR*(SPIN_Y(2)+SPIN_Y(4))
            WARP_SPIN_Y = -TWO*HBAR*(SPIN_X(2)+SPIN_X(4))
            E(ROW+1:ROW+6,ROW+4) = E(ROW+1:ROW+6,ROW+4) + CORRECTION*WARP_SPIN_X
            E(ROW+1:ROW+6,ROW+5) = E(ROW+1:ROW+6,ROW+5) + CORRECTION*WARP_SPIN_Y
         ENDIF
         DO NODE=1,ELGP
            COL = 6*(NODE-1)
            E(ROW+1:ROW+6,COL+1) = E(ROW+1:ROW+6,COL+1) + CORRECTION*SPIN_X(NODE)
            E(ROW+1:ROW+6,COL+2) = E(ROW+1:ROW+6,COL+2) + CORRECTION*SPIN_Y(NODE)
         ENDDO
      ENDDO
      END SUBROUTINE APPLY_GRID_NORMAL_ROTATION
