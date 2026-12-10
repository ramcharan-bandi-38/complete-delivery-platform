import {
  Module,
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  Injectable,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import {
  IsString,
  IsNumber,
  IsOptional,
  IsBoolean,
  IsUUID,
  Min,
  MinLength,
} from 'class-validator';
import { DatabaseService } from '../../common/database/database.service';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';

export class CreateProductDto {
  @IsUUID()
  storeId: string;

  @IsUUID()
  categoryId: string;

  @IsOptional()
  @IsString()
  sku?: string;

  @IsString()
  @MinLength(2)
  name: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  imageUrl?: string;

  @IsNumber()
  @Min(0)
  price: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  discountPrice?: number;

  @IsNumber()
  @Min(0)
  stockQuantity: number;

  @IsOptional()
  @IsString()
  unit?: string;
}

export class UpdateProductDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  imageUrl?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  price?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  discountPrice?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  stockQuantity?: number;

  @IsOptional()
  @IsBoolean()
  isAvailable?: boolean;
}

@Injectable()
export class ProductsService {
  constructor(private readonly db: DatabaseService) {}

  async searchProducts(query: {
    q?: string;
    categoryId?: string;
    storeId?: string;
    minPrice?: number;
    maxPrice?: number;
  }) {
    const conditions: string[] = ['p.is_available = TRUE', 'p.stock_quantity > 0'];
    const params: any[] = [];

    if (query.q && query.q.trim()) {
      params.push(query.q.trim());
      conditions.push(`to_tsvector('english', p.name) @@ plainto_tsquery('english', $${params.length})`);
    }
    if (query.categoryId) {
      params.push(query.categoryId);
      conditions.push(`p.category_id = $${params.length}`);
    }
    if (query.storeId) {
      params.push(query.storeId);
      conditions.push(`p.store_id = $${params.length}`);
    }
    if (query.minPrice !== undefined) {
      params.push(query.minPrice);
      conditions.push(`COALESCE(p.discount_price, p.price) >= $${params.length}`);
    }
    if (query.maxPrice !== undefined) {
      params.push(query.maxPrice);
      conditions.push(`COALESCE(p.discount_price, p.price) <= $${params.length}`);
    }

    const res = await this.db.query(
      `SELECT p.*, s.name AS store_name, c.name AS category_name
       FROM products p
       JOIN stores s ON s.id = p.store_id
       JOIN product_categories c ON c.id = p.category_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY p.created_at DESC
       LIMIT 100`,
      params,
    );
    return res.rows;
  }

  async getById(productId: string) {
    const res = await this.db.query(
      `SELECT p.*, s.name AS store_name, c.name AS category_name
       FROM products p
       JOIN stores s ON s.id = p.store_id
       JOIN product_categories c ON c.id = p.category_id
       WHERE p.id = $1`,
      [productId],
    );
    if (!res.rows[0]) throw new NotFoundException('Product not found');
    return res.rows[0];
  }

  async createProduct(userId: string, dto: CreateProductDto) {
    await this.assertStoreOwnership(userId, dto.storeId);
    const res = await this.db.query(
      `INSERT INTO products (
         store_id, category_id, sku, name, description, image_url,
         price, discount_price, stock_quantity, unit
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        dto.storeId,
        dto.categoryId,
        dto.sku || null,
        dto.name,
        dto.description || null,
        dto.imageUrl || null,
        dto.price,
        dto.discountPrice ?? null,
        dto.stockQuantity,
        dto.unit || '1 pc',
      ],
    );
    return res.rows[0];
  }

  async updateProduct(userId: string, productId: string, dto: UpdateProductDto) {
    const prod = await this.db.query('SELECT store_id FROM products WHERE id = $1', [productId]);
    if (!prod.rows[0]) throw new NotFoundException('Product not found');
    await this.assertStoreOwnership(userId, prod.rows[0].store_id);

    const res = await this.db.query(
      `UPDATE products SET
         name = COALESCE($1, name),
         description = COALESCE($2, description),
         image_url = COALESCE($3, image_url),
         price = COALESCE($4, price),
         discount_price = COALESCE($5, discount_price),
         stock_quantity = COALESCE($6, stock_quantity),
         is_available = COALESCE($7, is_available),
         updated_at = NOW()
       WHERE id = $8
       RETURNING *`,
      [
        dto.name ?? null,
        dto.description ?? null,
        dto.imageUrl ?? null,
        dto.price ?? null,
        dto.discountPrice ?? null,
        dto.stockQuantity ?? null,
        dto.isAvailable ?? null,
        productId,
      ],
    );
    return res.rows[0];
  }

  async deleteProduct(userId: string, productId: string) {
    const prod = await this.db.query('SELECT store_id FROM products WHERE id = $1', [productId]);
    if (!prod.rows[0]) throw new NotFoundException('Product not found');
    await this.assertStoreOwnership(userId, prod.rows[0].store_id);

    // Soft-disable if referenced by historical orders; otherwise delete cleanly
    const orderRef = await this.db.query(
      'SELECT 1 FROM order_items WHERE product_id = $1 LIMIT 1',
      [productId],
    );
    if (orderRef.rows.length > 0) {
      await this.db.query(
        'UPDATE products SET is_available = FALSE, stock_quantity = 0, updated_at = NOW() WHERE id = $1',
        [productId],
      );
      return { deleted: false, archived: true };
    }

    await this.db.query('DELETE FROM products WHERE id = $1', [productId]);
    return { deleted: true };
  }

  private async assertStoreOwnership(userId: string, storeId: string) {
    const check = await this.db.query(
      `SELECT 1 FROM stores s
       JOIN merchants m ON m.id = s.merchant_id
       WHERE s.id = $1 AND m.user_id = $2`,
      [storeId, userId],
    );
    if (!check.rows[0]) {
      throw new ForbiddenException('Unauthorized access to store inventory');
    }
  }
}

@Controller('products')
export class ProductsController {
  constructor(private readonly productsService: ProductsService) {}

  @Get()
  search(
    @Query('q') q?: string,
    @Query('categoryId') categoryId?: string,
    @Query('storeId') storeId?: string,
    @Query('minPrice') minPrice?: number,
    @Query('maxPrice') maxPrice?: number,
  ) {
    return this.productsService.searchProducts({
      q,
      categoryId,
      storeId,
      minPrice: minPrice !== undefined ? Number(minPrice) : undefined,
      maxPrice: maxPrice !== undefined ? Number(maxPrice) : undefined,
    });
  }

  @Get(':id')
  getOne(@Param('id') id: string) {
    return this.productsService.getById(id);
  }

  @Post()
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('MERCHANT')
  create(@Req() req: any, @Body() dto: CreateProductDto) {
    return this.productsService.createProduct(req.user.sub, dto);
  }

  @Patch(':id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('MERCHANT')
  update(@Req() req: any, @Param('id') id: string, @Body() dto: UpdateProductDto) {
    return this.productsService.updateProduct(req.user.sub, id, dto);
  }

  @Delete(':id')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('MERCHANT')
  remove(@Req() req: any, @Param('id') id: string) {
    return this.productsService.deleteProduct(req.user.sub, id);
  }
}

@Module({
  controllers: [ProductsController],
  providers: [ProductsService],
  exports: [ProductsService],
})
export class ProductsModule {}
