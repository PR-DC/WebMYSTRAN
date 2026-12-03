      SUBROUTINE WEB_ASSUME_QUAD_STRESSES(STIFFNESS, XSD, YSD, SSS, HHH, DETJ, STRAIN, VALID)
! Three constant Cartesian bending stresses and two linear modes along
! the centroid's isoparametric tangent directions.
! C^-1 P (integral(P' C^-1 P))^-1 integral(P' B) gives the projected strain operator.
      USE PENTIUM_II_KIND, ONLY : DOUBLE, LONG
      USE JAC2D_Interface, ONLY : JAC2D
      USE INVERT_FF_MAT_Interface, ONLY : INVERT_FF_MAT
      USE MATMULT_FFF_Interface, ONLY : MATMULT_FFF
      USE MATMULT_FFF_T_Interface, ONLY : MATMULT_FFF_T
      IMPLICIT NONE
      REAL(DOUBLE), INTENT(IN) :: STIFFNESS(3,3), XSD(4), YSD(4), SSS(2), HHH(2), DETJ(4)
      REAL(DOUBLE), INTENT(INOUT) :: STRAIN(3,8,4)
      LOGICAL, INTENT(OUT) :: VALID
      REAL(DOUBLE) :: COMPLIANCE(3,3), CENTER_JAC(2,2), CENTER_INV(2,2), CENTER_DET
      REAL(DOUBLE) :: XR, YR, XS, YS, LENGTH_R, LENGTH_S, R, S, WEIGHT, R_MODE, S_MODE
      REAL(DOUBLE) :: P(3,5), COMPLIANCE_P(3,5,4), H(5,5), POINT_H(5,5)
      REAL(DOUBLE) :: G(5,8), POINT_G(5,8), STRESS_COEFFICIENTS(5,8)
      INTEGER(LONG) :: POINT, GI, GJ, ROW, COL, INFO

      VALID = .FALSE.
      CALL JAC2D ( 0.0D0, 0.0D0, XSD, YSD, 'N', CENTER_JAC, CENTER_INV, CENTER_DET )
      IF (CENTER_DET <= TINY(CENTER_DET) .OR. ANY(DETJ <= TINY(CENTER_DET))) RETURN
      LENGTH_R = SQRT(CENTER_JAC(1,1)**2 + CENTER_JAC(1,2)**2)
      LENGTH_S = SQRT(CENTER_JAC(2,1)**2 + CENTER_JAC(2,2)**2)
      IF (MIN(LENGTH_R,LENGTH_S) <= TINY(LENGTH_R)) RETURN
      XR = CENTER_JAC(1,1)/LENGTH_R
      YR = CENTER_JAC(1,2)/LENGTH_R
      XS = CENTER_JAC(2,1)/LENGTH_S
      YS = CENTER_JAC(2,2)/LENGTH_S

      DO COL=1,3
         DO ROW=1,3
            COMPLIANCE(ROW,COL) = STIFFNESS(ROW,COL)
            P(ROW,COL) = 0.0D0
         ENDDO
         P(COL,COL) = 1.0D0
      ENDDO
      CALL INVERT_FF_MAT ( 'WEB_ASSUME_QUAD_STRESSES', 'QUAD4 SECTION STIFFNESS', COMPLIANCE, 3, INFO )
      IF (INFO /= 0) RETURN
      DO ROW=1,5
         DO COL=1,5
            H(ROW,COL) = 0.0D0
         ENDDO
         DO COL=1,8
            G(ROW,COL) = 0.0D0
         ENDDO
      ENDDO

      POINT = 0
      DO GI=1,2
         R = SSS(GI)
         DO GJ=1,2
            S = SSS(GJ)
            POINT = POINT+1
            WEIGHT = DETJ(POINT)*HHH(GI)*HHH(GJ)
! The determinant is affine. Averaging over opposite Gauss coordinates
! gives det J(r,0) and det J(0,s) for the modes directed along r and s.
            S_MODE = S*CENTER_DET/(0.5D0*(DETJ(2*GI-1)+DETJ(2*GI)))
            R_MODE = R*CENTER_DET/(0.5D0*(DETJ(GJ)+DETJ(GJ+2)))
            P(1,4) = XR*XR*S_MODE
            P(2,4) = YR*YR*S_MODE
            P(3,4) = XR*YR*S_MODE
            P(1,5) = XS*XS*R_MODE
            P(2,5) = YS*YS*R_MODE
            P(3,5) = XS*YS*R_MODE
            CALL MATMULT_FFF ( COMPLIANCE, P, 3, 3, 5, COMPLIANCE_P(1,1,POINT) )
            CALL MATMULT_FFF_T ( P, COMPLIANCE_P(1,1,POINT), 3, 5, 5, POINT_H )
            CALL MATMULT_FFF_T ( P, STRAIN(1,1,POINT), 3, 5, 8, POINT_G )
            DO COL=1,5
               DO ROW=1,5
                  H(ROW,COL) = H(ROW,COL) + WEIGHT*POINT_H(ROW,COL)
               ENDDO
            ENDDO
            DO COL=1,8
               DO ROW=1,5
                  G(ROW,COL) = G(ROW,COL) + WEIGHT*POINT_G(ROW,COL)
               ENDDO
            ENDDO
         ENDDO
      ENDDO

      CALL INVERT_FF_MAT ( 'WEB_ASSUME_QUAD_STRESSES', 'QUAD4 STRESS FLEXIBILITY', H, 5, INFO )
      IF (INFO /= 0) RETURN
      CALL MATMULT_FFF ( H, G, 5, 5, 8, STRESS_COEFFICIENTS )
      DO POINT=1,4
         CALL MATMULT_FFF ( COMPLIANCE_P(1,1,POINT), STRESS_COEFFICIENTS, 3, 5, 8, STRAIN(1,1,POINT) )
      ENDDO
      VALID = .TRUE.
      END SUBROUTINE WEB_ASSUME_QUAD_STRESSES

      SUBROUTINE WEB_ENHANCE_QUAD_MEMBRANE(STIFFNESS, XSD, YSD, SSS, HHH, DETJ, STRAIN, VALID)
! Four incompatible membrane strain modes from the center Jacobian.
! Scaling by the inverse point Jacobian determinant preserves the constant-strain patch test.
      USE PENTIUM_II_KIND, ONLY : DOUBLE, LONG
      USE JAC2D_Interface, ONLY : JAC2D
      USE INVERT_FF_MAT_Interface, ONLY : INVERT_FF_MAT
      IMPLICIT NONE
      REAL(DOUBLE), INTENT(IN) :: STIFFNESS(3,3), XSD(4), YSD(4), SSS(2), HHH(2), DETJ(4)
      REAL(DOUBLE), INTENT(INOUT) :: STRAIN(3,8,4)
      LOGICAL, INTENT(OUT) :: VALID
      REAL(DOUBLE) :: CENTER_JAC(2,2), CENTER_INV(2,2), CENTER_DET, SCALE, WEIGHT, DR(2), DS(2)
      REAL(DOUBLE) :: ENHANCED(3,4,4), H(4,4), F(4,8), COEFFICIENTS(4,8), ETD(4,3)
      INTEGER(LONG) :: GI, GJ, POINT, INFO

      VALID = .FALSE.
      IF (ANY(DETJ <= TINY(1.0D0))) RETURN
      CALL JAC2D (0.0D0, 0.0D0, XSD, YSD, 'N', CENTER_JAC, CENTER_INV, CENTER_DET)
      IF (CENTER_DET <= TINY(1.0D0)) RETURN
      ENHANCED = 0.0D0
      H = 0.0D0
      F = 0.0D0
      POINT = 0
      DO GI=1,2
         DO GJ=1,2
            POINT = POINT + 1
            SCALE = CENTER_DET/DETJ(POINT)
            DR = SCALE*SSS(GI)*CENTER_INV(:,1)
            DS = SCALE*SSS(GJ)*CENTER_INV(:,2)
            ENHANCED(1,1,POINT) = DR(1)
            ENHANCED(3,1,POINT) = DR(2)
            ENHANCED(2,2,POINT) = DR(2)
            ENHANCED(3,2,POINT) = DR(1)
            ENHANCED(1,3,POINT) = DS(1)
            ENHANCED(3,3,POINT) = DS(2)
            ENHANCED(2,4,POINT) = DS(2)
            ENHANCED(3,4,POINT) = DS(1)
            WEIGHT = DETJ(POINT)*HHH(GI)*HHH(GJ)
            ETD = MATMUL(TRANSPOSE(ENHANCED(:,:,POINT)),STIFFNESS)
            H = H + WEIGHT*MATMUL(ETD,ENHANCED(:,:,POINT))
            F = F + WEIGHT*MATMUL(ETD,STRAIN(:,:,POINT))
         ENDDO
      ENDDO
      CALL INVERT_FF_MAT ('WEB_ENHANCE_QUAD_MEMBRANE', 'QUAD4 ENHANCED STRAIN STIFFNESS', H, 4, INFO)
      IF (INFO /= 0) RETURN
      COEFFICIENTS = MATMUL(H,F)
      DO POINT=1,4
         STRAIN(:,:,POINT) = STRAIN(:,:,POINT) - MATMUL(ENHANCED(:,:,POINT),COEFFICIENTS)
      ENDDO
      VALID = .TRUE.
      END SUBROUTINE WEB_ENHANCE_QUAD_MEMBRANE
