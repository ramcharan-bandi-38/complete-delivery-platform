import {
  Module,
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
  Req,
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsUUID, IsInt, Min, IsOptional, IsBoolean } from 'class-validator';
import { DatabaseService } from '../../common/database/database.service';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';

export class AddCartItemDto {
  @IsUUID()
  productId: string;

  @IsInt()
  @Min(1)
  quantity: number;

  @IsOptional()
  @IsBoolean()
  clearExistingCart?: boolean;
}

export class UpdateCartItemDto {
  @IsInt()
  @Min(0)
  quantity: number;
}

@Injectable()
export class CartService {
  constructor(private readonly db: DatabaseService) {}

  async getCart(userId: string) {
    const customerId = await this.getCustomerId(userId);
    const cartRes = await this.db.query(
      `SELECT sc.id, sc.store_id, s.name AS store_name
       FROM shopping_carts sc
       LEFT JOIN stores s ON s.id = sc.store_id
       WHERE sc.customer_id = $1`,
      [customerId],
    );

    const cart = cartRes.rows[0];
    if (!cart) return { items: [], subtotal: 0, storeId: null };

    const itemsRes = await this.db.query(
      `SELECT ci.id, ci.product_id, ci.quantity,
              p.name, p.image_url, p.price, p.discount_price, p.stock_quantity, p.is_available, p.unit,
              COALESCE(p.discount_price, p.price) AS effective_price,
              (COALESCE(p.discount_price, p.price) * ci.quantity) AS line_total
       FROM cart_items ci
       JOIN products p ON p.id = ci.product_id
       WHERE ci.cart_id = $1
       ORDER BY ci.created_at ASC`,
      [cart.id],
    );

    const subtotal = itemsRes.rows.reduce(
      (sum, item) => sum + parseFloat(item.line_total),
      0,
    );

    return {
      cartId: cart.id,
      storeId: cart.store_id,
      storeName: cart.store_name,
      items: itemsRes.rows,
      subtotal: Number(subtotal.toFixed(2)),
    };
  }

  async addItem(userId: string, dto: AddCartItemDto) {
    const customerId = await this.getCustomerId(userId);

    const productRes = await this.db.query(
      'SELECT id, store_id, stock_quantity, is_available FROM products WHERE id = $1',
      [dto.productId],
    );
    const product = productRes.rows[0];
    if (!product || !product.is_available) {
      throw new NotFoundException('Product is unavailable');
    }
    if (product.stock_quantity < dto.quantity) {
      throw new BadRequestException(`Only ${product.stock_quantity} items remaining in stock`);
    }

    await this.db.withTransaction(async (client) => {
      const cartRes = await client.query(
        'SELECT id, store_id FROM shopping_carts WHERE customer_id = $1 FOR UPDATE',
        [customerId],
      );
      const cart = cartRes.rows[0];

      if (cart.store_id && cart.store_id !== product.store_id) {
        if (!dto.clearExistingCart) {
          throw new BadRequestException({
            errorCode: 'DIFFERENT_STORE_CART',
            message: 'Your cart contains items from another store. Clear cart to switch stores?',
          });
        }
        await client.query('DELETE FROM cart_items WHERE cart_id = $1', [cart.id]);
      }

      await client.query(
        'UPDATE shopping_carts SET store_id = $1, updated_at = NOW() WHERE id = $2',
        [product.store_id, cart.id],
      );

      await client.query(
        `INSERT INTO cart_items (cart_id, product_id, quantity)
         VALUES ($1, $2, $3)
         ON CONFLICT (cart_id, product_id)
         DO UPDATE SET quantity = cart_items.quantity + EXCLUDED.quantity, updated_at = NOW()`,
        [cart.id, dto.productId, dto.quantity],
      );
    });

    return this.getCart(userId);
  }

  async updateItemQuantity(userId: string, productId: string, quantity: number) {
    const customerId = await this.getCustomerId(userId);
    const cartRes = await this.db.query(
      'SELECT id FROM shopping_carts WHERE customer_id = $1',
      [customerId],
    );
    const cartId = cartRes.rows[0]?.id;

    if (quantity === 0) {
      await this.db.query(
        'DELETE FROM cart_items WHERE cart_id = $1 AND product_id = $2',
        [cartId, productId],
      );
    } else {
      const prod = await this.db.query(
        'SELECT stock_quantity FROM products WHERE id = $1',
        [productId],
      );
      if (!prod.rows[0] || prod.rows[0].stock_quantity < quantity) {
        throw new BadRequestException('Requested quantity exceeds available stock');
      }
      await this.db.query(
        'UPDATE cart_items SET quantity = $1, updated_at = NOW() WHERE cart_id = $2 AND product_id = $3',
        [quantity, cartId, productId],
      );
    }

    const remaining = await this.db.query(
      'SELECT COUNT(*)::int AS cnt FROM cart_items WHERE cart_id = $1',
      [cartId],
    );
    if (remaining.rows[0].cnt === 0) {
      await this.db.query('UPDATE shopping_carts SET store_id = NULL WHERE id = $1', [cartId]);
    }

    return this.getCart(userId);
  }

  async clearCart(userId: string) {
    const customerId = await this.getCustomerId(userId);
    const cartRes = await this.db.query(
      'SELECT id FROM shopping_carts WHERE customer_id = $1',
      [customerId],
    );
    if (cartRes.rows[0]) {
      await this.db.query('DELETE FROM cart_items WHERE cart_id = $1', [cartRes.rows[0].id]);
      await this.db.query('UPDATE shopping_carts SET store_id = NULL WHERE id = $1', [
        cartRes.rows[0].id,
      ]);
    }
    return { items: [], subtotal: 0, storeId: null };
  }

  private async getCustomerId(userId: string): Promise<string> {
    const res = await this.db.query('SELECT id FROM customers WHERE user_id = $1', [userId]);
    if (!res.rows[0]) throw new NotFoundException('Customer profile not found');
    return res.rows[0].id;
  }
}

@Controller('cart')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('CUSTOMER')
export class CartController {
  constructor(private readonly cartService: CartService) {}

  @Get()
  getCart(@Req() req: any) {
    return this.cartService.getCart(req.user.sub);
  }

  @Post('items')
  addItem(@Req() req: any, @Body() dto: AddCartItemDto) {
    return this.cartService.addItem(req.user.sub, dto);
  }

  @Patch('items/:productId')
  updateItem(
    @Req() req: any,
    @Param('productId') productId: string,
    @Body() dto: UpdateCartItemDto,
  ) {
    return this.cartService.updateItemQuantity(req.user.sub, productId, dto.quantity);
  }

  @Delete()
  clear(@Req() req: any) {
    return this.cartService.clearCart(req.user.sub);
  }
}

@Module({
  controllers: [CartController],
  providers: [CartService],
  exports: [CartService],
})
export class CartModule {}
